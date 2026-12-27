#import <AppKit/AppKit.h>
#import <Security/Security.h>
#import <fcntl.h>
#import <signal.h>
#import <sys/stat.h>
#import <unistd.h>

static NSFileManager *files(void) { return NSFileManager.defaultManager; }

static NSString *home(void) {
    NSString *value = NSProcessInfo.processInfo.environment[@"HOME"];
    return value.isAbsolutePath ? value : NSHomeDirectory();
}

static NSString *sharingPath(void) {
    NSString *setting = NSProcessInfo.processInfo.environment[@"NEB_SHARING_FILE"];
    return setting.isAbsolutePath ? setting : [home() stringByAppendingPathComponent:@".config/nebuchadnezzar/sharing.json"];
}

static NSArray<NSString *> *assetNames(void) { return @[@"desktop", @"shell", @"files"]; }

// The vendor helper is its own signed application on the read-only image.
// Keep its Developer ID and version bound to the launcher that reviewed it.
static NSURL *verifiedDesktopHelper(NSURL *folder) {
    NSURL *root = folder.URLByResolvingSymlinksInPath;
    NSURL *helper = [root URLByAppendingPathComponent:@".ozwell-helpers/CuaDriver.app"];
    NSNumber *readOnly = nil;
    if (![helper.URLByResolvingSymlinksInPath.path isEqual:helper.path] ||
        ![helper getResourceValue:&readOnly forKey:NSURLVolumeIsReadOnlyKey error:nil] || !readOnly.boolValue) return nil;
    SecRequirementRef requirement = NULL;
    SecStaticCodeRef code = NULL;
    CFStringRef vendor = CFSTR("anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and identifier \"com.trycua.driver\" and certificate leaf[subject.OU] = \"YCK386LBJ7\" and info[CFBundleVersion] = \"0.38.0\"");
    OSStatus status = SecRequirementCreateWithString(vendor, kSecCSDefaultFlags, &requirement);
    if (status == errSecSuccess) status = SecStaticCodeCreateWithPath((__bridge CFURLRef)helper, kSecCSDefaultFlags, &code);
    if (status == errSecSuccess) status = SecStaticCodeCheckValidity(code, kSecCSCheckAllArchitectures | kSecCSStrictValidate | kSecCSCheckNestedCode, requirement);
    if (code) CFRelease(code);
    if (requirement) CFRelease(requirement);
    return status == errSecSuccess ? helper : nil;
}

// Read the one small regular data file outside the sealed app. The image pads
// this slot with spaces after the URL's newline. The daemon expects just the URL.
static NSString *invitationAt(NSURL *folder) {
    NSURL *slot = [folder URLByAppendingPathComponent:@".ozwell-pairing"];
    int fd = open(slot.fileSystemRepresentation, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return nil;
    struct stat info;
    char bytes[2051];
    ssize_t n = -1;
    if (fstat(fd, &info) == 0 && S_ISREG(info.st_mode) && info.st_size <= (off_t)(sizeof(bytes) - 1)) {
        n = read(fd, bytes, sizeof(bytes));
    }
    close(fd);
    if (n <= 0 || n > 2050) return nil;
    NSString *data = [[NSString alloc] initWithBytes:bytes length:(NSUInteger)n encoding:NSASCIIStringEncoding];
    NSString *pattern = @"\\A(https?://(?:[A-Za-z0-9._-]+|\\[[A-Fa-f0-9:]+\\])(?::[0-9]+)?)/pair/[A-Za-z0-9_-]{43}\\n *\\z";
    if (!data || [data rangeOfString:pattern options:NSRegularExpressionSearch].location == NSNotFound) return nil;
    NSString *link = [data substringToIndex:[data rangeOfString:@"\n"].location];
    NSURLComponents *url = [NSURLComponents componentsWithString:link];
    if (!url.host.length || url.port.unsignedIntegerValue > 65535) return nil;
    if ([url.scheme isEqual:@"http"] && ![@[@"localhost", @"127.0.0.1", @"[::1]", @"::1"] containsObject:url.host.lowercaseString]) return nil;
    return link;
}

static NSTextField *label(NSString *text) {
    NSTextField *field = [NSTextField wrappingLabelWithString:text];
    field.selectable = YES;
    field.preferredMaxLayoutWidth = 436;
    return field;
}

@interface ConnectWindow : NSObject <NSApplicationDelegate, NSWindowDelegate>
@end

@implementation ConnectWindow {
    NSWindow *_window;
    NSTextField *_host, *_status;
    NSArray<NSButton *> *_checks;
    NSButton *_connect, *_cancel;
    NSString *_link, *_privateDir, *_desktopSocket;
    NSURL *_invitationFolder, *_desktopApp;
    NSTask *_task;
    NSRunningApplication *_desktopHelper;
    BOOL _configOK, _busy, _stopping, _quitting, _openingHelper;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    _window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 484, 352)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable
        backing:NSBackingStoreBuffered defer:NO];
    _window.title = @"Connect Neb";
    _window.delegate = self;
    _window.releasedWhenClosed = NO;
    _host = label(@"");
    _host.font = [NSFont boldSystemFontOfSize:17];
    _host.maximumNumberOfLines = 2;
    _host.lineBreakMode = NSLineBreakByTruncatingMiddle;
    NSTextField *intro = label(@"Choose what agents may use while Neb is running.");
    NSMutableArray *checks = [NSMutableArray array];
    for (NSString *name in @[@"Desktop — view and control this session", @"Shell — run commands as your user", @"Files — read and write in your shared folder"]) {
        [checks addObject:[NSButton checkboxWithTitle:name target:nil action:nil]];
    }
    _checks = [checks copy];
    NSTextField *folder = label(@"");
    folder.maximumNumberOfLines = 2;
    folder.lineBreakMode = NSLineBreakByTruncatingMiddle;
    folder.textColor = NSColor.secondaryLabelColor;
    _status = label(@"");
    _connect = [NSButton buttonWithTitle:@"Connect" target:self action:@selector(connect:)];
    _cancel = [NSButton buttonWithTitle:@"Cancel" target:self action:@selector(cancel:)];
    _cancel.keyEquivalent = @"\033";
    NSStackView *buttons = [NSStackView stackViewWithViews:@[_cancel, _connect]];
    NSStackView *stack = [NSStackView stackViewWithViews:@[_host, intro, _checks[0], _checks[1], _checks[2], folder, _status, buttons]];
    stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    stack.alignment = NSLayoutAttributeLeading;
    stack.spacing = 10;
    stack.translatesAutoresizingMaskIntoConstraints = NO;
    [_window.contentView addSubview:stack];
    [NSLayoutConstraint activateConstraints:@[
        [stack.leadingAnchor constraintEqualToAnchor:_window.contentView.leadingAnchor constant:24],
        [stack.trailingAnchor constraintEqualToAnchor:_window.contentView.trailingAnchor constant:-24],
        [stack.topAnchor constraintEqualToAnchor:_window.contentView.topAnchor constant:22],
        [stack.bottomAnchor constraintLessThanOrEqualToAnchor:_window.contentView.bottomAnchor constant:-16],
    ]];
    _configOK = [self loadChoices:folder];
    [_window center];
    [_window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    NSURL *volume = NSBundle.mainBundle.bundleURL.URLByDeletingLastPathComponent;
    _link = invitationAt(volume);
    if (!_link) {
        // On a translocated launch Finder may expose only the app. Ask the owner
        // for the original mounted image rather than guessing among invitations.
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        panel.canChooseDirectories = YES;
        panel.canChooseFiles = NO;
        panel.directoryURL = [NSURL fileURLWithPath:@"/Volumes"];
        panel.message = @"Select the mounted Connect Neb disk image from Add device.";
        panel.prompt = @"Use Disk Image";
        if ([panel runModal] == NSModalResponseOK) { volume = panel.URL; _link = invitationAt(volume); }
    }
    if (_link) _invitationFolder = volume;
    _host.stringValue = _link ? [_link componentsSeparatedByString:@"/pair/"].firstObject : @"Pairing invitation unavailable";
    _host.toolTip = _host.stringValue;
    if (!_link) _status.stringValue = @"Download a fresh disk image from Add device and open Connect Neb inside it.";
    [self refresh];
}

- (BOOL)loadChoices:(NSTextField *)folder {
    NSError *error = nil;
    NSData *data = [NSData dataWithContentsOfFile:sharingPath() options:0 error:&error];
    NSArray *assets = assetNames();
    NSString *root = home();
    if (data) {
        NSDictionary *saved = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if (![saved isKindOfClass:NSDictionary.class] || ![saved[@"version"] isEqual:@1] ||
            ![saved[@"assets"] isKindOfClass:NSArray.class]) goto invalid;
        assets = saved[@"assets"];
        if ([NSSet setWithArray:assets].count != assets.count ||
            ![[NSSet setWithArray:assets] isSubsetOfSet:[NSSet setWithArray:assetNames()]]) goto invalid;
        if (saved[@"fs_root"]) {
            if (![saved[@"fs_root"] isKindOfClass:NSString.class] || ![saved[@"fs_root"] isAbsolutePath]) goto invalid;
            root = saved[@"fs_root"];
        }
    } else if (!(error.code == NSFileReadNoSuchFileError && [error.domain isEqual:NSCocoaErrorDomain])) {
        goto invalid;
    }
    for (NSUInteger i = 0; i < _checks.count; ++i) _checks[i].state = [assets containsObject:assetNames()[i]] ? NSControlStateValueOn : NSControlStateValueOff;
    folder.stringValue = [@"Shared folder: " stringByAppendingString:root];
    folder.toolTip = root;
    return YES;
invalid:
    _status.stringValue = @"Neb could not read your saved sharing settings. Check your sharing.json file and reopen the app.";
    return NO;
}

- (void)refresh {
    _connect.enabled = _link && _configOK && !_busy;
    for (NSButton *check in _checks) check.enabled = _connect.enabled;
    _cancel.title = _busy ? @"Stop" : @"Cancel";
    _cancel.enabled = !_stopping;
}

- (void)finish:(NSString *)message {
    if (_desktopHelper && !_desktopHelper.terminated) {
        // This handle denotes only the private instance that we launched.
        // Its endpoint must close even if a permission guide is still open.
        [_desktopHelper forceTerminate];
    }
    _desktopHelper = nil;
    _desktopSocket = nil;
    _desktopApp = nil;
    if (_privateDir) [files() removeItemAtPath:_privateDir error:nil];
    _privateDir = nil;
    _busy = NO; _stopping = NO;
    _status.stringValue = message;
    [self refresh];
    if (_quitting) [NSApp replyToApplicationShouldTerminate:YES];
}

// The sealed app contains the runtime, CLI, and dependencies. Launching the
// daemon directly also lets Stop disconnect it before the app quits.
- (void)runNeb:(NSArray *)args output:(void (^)(NSString *))output done:(void (^)(int))done {
    NSTask *task = [NSTask new];
    task.executableURL = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/Helpers/node"];
    NSString *cli = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"neb/dist/neb/cli.js"];
    task.arguments = [@[cli] arrayByAddingObjectsFromArray:args];
    NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
    [env removeObjectsForKeys:@[@"NODE_OPTIONS", @"NODE_PATH", @"NEB_CUA_APP", @"NEB_CUA_SOCKET"]];
    NSString *helpers = task.executableURL.URLByDeletingLastPathComponent.path;
    if (_desktopSocket) {
        env[@"NEB_CUA_APP"] = _desktopApp.path;
        env[@"NEB_CUA_SOCKET"] = _desktopSocket;
    }
    env[@"PATH"] = [NSString stringWithFormat:@"%@:%@", helpers, env[@"PATH"] ?: @"/usr/bin:/bin:/usr/sbin:/sbin"];
    env[@"NEB_LOG_LEVEL"] = @"info"; // Connection state is reported via the CLI's lifecycle events.
    task.environment = env;
    task.currentDirectoryURL = [NSURL fileURLWithPath:_privateDir];
    task.standardInput = NSFileHandle.fileHandleWithNullDevice;
    NSPipe *pipe = output ? [NSPipe pipe] : nil;
    task.standardOutput = pipe ?: NSFileHandle.fileHandleWithNullDevice;
    task.standardError = task.standardOutput;
    dispatch_source_t reader = nil;
    void (^drain)(void) = nil;
    if (pipe) {
        // Read and drain on the same queue as termination. A fast CLI failure
        // may write its only diagnostic immediately before it exits.
        NSFileHandle *handle = pipe.fileHandleForReading;
        int fd = handle.fileDescriptor;
        if (fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK) < 0) { done(-1); return; }
        reader = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, fd, 0, dispatch_get_main_queue());
        NSMutableData *pending = [NSMutableData data];
        NSData *separator = [NSData dataWithBytes:"\n" length:1];
        __block BOOL eof = NO;
        drain = ^{
            if (eof) return;
            char buffer[8192];
            ssize_t length;
            while ((length = read(fd, buffer, sizeof(buffer))) > 0) {
                [pending appendBytes:buffer length:(NSUInteger)length];
                NSRange newline;
                while ((newline = [pending rangeOfData:separator options:0 range:NSMakeRange(0, pending.length)]).location != NSNotFound) {
                    NSData *line = [pending subdataWithRange:NSMakeRange(0, newline.location)];
                    [pending replaceBytesInRange:NSMakeRange(0, NSMaxRange(newline)) withBytes:NULL length:0];
                    NSString *text = [[NSString alloc] initWithData:line encoding:NSUTF8StringEncoding];
                    if (text && !self->_stopping) output(text);
                }
                if (pending.length > 65536) [pending setLength:0];
            }
            if (length == 0) { eof = YES; dispatch_source_cancel(reader); }
        };
        dispatch_source_set_event_handler(reader, drain);
        dispatch_source_set_cancel_handler(reader, ^{ [handle closeFile]; });
        dispatch_resume(reader);
    }
    task.terminationHandler = ^(NSTask *ended) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (reader) { drain(); dispatch_source_cancel(reader); }
            if (self->_task != ended) return;
            self->_task = nil;
            if (self->_stopping) [self finish:@"Neb stopped."];
            else done(ended.terminationStatus);
        });
    };
    _task = task;
    if (![task launchAndReturnError:nil]) {
        if (reader) dispatch_source_cancel(reader);
        _task = nil;
        done(-1);
    }
}

- (void)connect:(id)sender {
    if (!_connect.enabled) return;
    _busy = YES;
    [self refresh];
    // Keep the pathname below the Unix-domain socket length limit even when
    // the user's temporary directory has a long name. mkdtemp creates it 0700.
    NSString *template = @"/tmp/org.mieweb.connect-neb.XXXXXX";
    NSMutableData *path = [[template dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
    [path appendBytes:"" length:1];
    if (!mkdtemp(path.mutableBytes)) { [self finish:@"Could not create a private setup folder."]; return; }
    _privateDir = [NSString stringWithUTF8String:path.bytes];
    NSString *linkPath = [_privateDir stringByAppendingPathComponent:@"pairing.txt"];
    if (![_link writeToFile:linkPath atomically:YES encoding:NSUTF8StringEncoding error:nil] ||
        chmod(linkPath.fileSystemRepresentation, 0600) != 0) { [self finish:@"Could not prepare the pairing invitation."]; return; }
    [self configure];
}

- (void)configure {
    NSMutableArray *chosen = [NSMutableArray array];
    for (NSUInteger i = 0; i < _checks.count; ++i) if (_checks[i].state == NSControlStateValueOn) [chosen addObject:assetNames()[i]];
    NSString *selection = chosen.count ? [chosen componentsJoinedByString:@","] : @"none";
    _status.stringValue = @"Saving your sharing choices…";
    [self runNeb:@[@"configure", @"--share", selection, @"--sharing-file", sharingPath()]
       output:nil done:^(int rc) {
        if (rc == -1) { [self finish:@"Could not start the bundled Neb runtime. Download the Mac app again from Add device."]; return; }
        if (rc != 0) { [self finish:@"Could not save your sharing choices. Check your Neb sharing settings and try again."]; return; }
        if (self->_checks[0].state == NSControlStateValueOn) [self openDesktopHelper];
        else [self startDaemon];
    }];
}

- (void)openDesktopHelper {
    _status.stringValue = @"Checking the signed desktop helper on the disk image…";
    _openingHelper = YES;
    NSURL *folder = _invitationFolder;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSURL *helper = verifiedDesktopHelper(folder);
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self->_stopping || !helper) {
                self->_openingHelper = NO;
                [self finish:self->_stopping ? @"Neb stopped." : @"Could not verify the desktop helper. Open Connect Neb from its original disk image or turn off Desktop."];
                return;
            }
            [self launchDesktopHelper:helper];
        });
    });
}

- (void)launchDesktopHelper:(NSURL *)helper {
    _status.stringValue = @"Opening Cua Driver. macOS may ask you to allow Accessibility and Screen Recording.";
    _desktopApp = helper;
    _desktopSocket = [_privateDir stringByAppendingPathComponent:@"desktop.sock"];
    NSWorkspaceOpenConfiguration *configuration = [NSWorkspaceOpenConfiguration configuration];
    configuration.createsNewApplicationInstance = YES;
    configuration.activates = NO;
    configuration.arguments = @[@"serve", @"--socket", _desktopSocket, @"--pid-file", [_privateDir stringByAppendingPathComponent:@"desktop.pid"]];
    [NSWorkspace.sharedWorkspace openApplicationAtURL:helper configuration:configuration completionHandler:^(NSRunningApplication *app, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            self->_openingHelper = NO;
            self->_desktopHelper = app;
            if (self->_stopping) { [self finish:@"Neb stopped."]; return; }
            if (!app || error) { [self finish:@"The desktop helper could not open. Download a new disk image or turn off Desktop to connect without it."]; return; }
            [self waitForDesktopSocket:app until:[NSDate dateWithTimeIntervalSinceNow:20]];
        });
    }];
}

- (void)waitForDesktopSocket:(NSRunningApplication *)app until:(NSDate *)deadline {
    if (!_busy || _desktopHelper != app) return;
    if (_stopping) { [self finish:@"Neb stopped."]; return; }
    struct stat info;
    if (!app.terminated && lstat(_desktopSocket.fileSystemRepresentation, &info) == 0 && S_ISSOCK(info.st_mode) && info.st_uid == geteuid()) {
        [self startDaemon];
        return;
    }
    if (app.terminated || deadline.timeIntervalSinceNow <= 0) {
        [self finish:@"The desktop helper could not start. Try again or turn off Desktop to share your other selections."];
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        [self waitForDesktopSocket:app until:deadline];
    });
}

- (void)startDaemon {
    _status.stringValue = @"Connecting to Orchestrator…";
    __block NSString *failure = @"Neb stopped before the connection finished. Check that the Orchestrator is reachable and try again.";
    NSString *key = [_privateDir stringByAppendingPathComponent:@"pairing.txt"];
    [self runNeb:@[@"--pairing-link-file", key, @"--sharing-file", sharingPath()]
       output:^(NSString *line) {
        if ([line containsString:@"\"event\":\"neb.channel.connected\""]) self->_status.stringValue = self->_desktopSocket ? @"Connected. Desktop sharing requires Accessibility and Screen Recording for Cua Driver. Keep this window open while sharing." : @"Connected. Keep this window open while sharing.";
        else if ([line containsString:@"\"event\":\"neb.channel.disconnected\""]) self->_status.stringValue = @"Connection lost. Neb is reconnecting…";
        else if ([line containsString:@"enrollment key is invalid"]) failure = @"The pairing key expired or was already used. Download a fresh disk image from Add device.";
        else if ([line containsString:@"already paired"] || [line containsString:@"different orchestrator"]) failure = @"This Mac already has a different Neb registration. Use its original invitation or reconnect with its saved identity.";
        else if ([line containsString:@"EADDRINUSE"] || [line containsString:@"identity is locked"]) failure = @"Another Neb instance may be running. Stop it and click Connect again.";
        else if ([line containsString:@"EMP"] || [line containsString:@"emergency circuit"]) failure = @"Neb’s emergency switch is active. Review it before reconnecting.";
    } done:^(int rc) { [self finish:rc == 0 ? @"Neb stopped." : failure]; }];
}

- (void)stop {
    if (!_busy || _stopping) return;
    _stopping = YES;
    [self refresh];
    _status.stringValue = @"Stopping Neb…";
    NSTask *task = _task;
    if (!task && !_openingHelper) { [self finish:@"Neb stopped."]; return; }
    if (!task.running) return; // An already queued termination handler completes shutdown.
    pid_t pid = task.processIdentifier;
    kill(getpgid(pid) == pid ? -pid : pid, SIGTERM);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self->_task == task && task.running) kill(getpgid(pid) == pid ? -pid : pid, SIGKILL);
    });
}

- (void)cancel:(id)sender { if (_busy) [self stop]; else [NSApp terminate:nil]; }
- (BOOL)windowShouldClose:(NSWindow *)window { [NSApp terminate:nil]; return NO; }
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    if (!_busy) return NSTerminateNow;
    _quitting = YES;
    [self stop];
    return NSTerminateLater;
}
@end

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        NSMenu *menu = [NSMenu new];
        NSMenuItem *appItem = [menu addItemWithTitle:@"" action:nil keyEquivalent:@""];
        NSMenu *appMenu = [NSMenu new];
        [appMenu addItemWithTitle:@"Quit Connect Neb" action:@selector(terminate:) keyEquivalent:@"q"];
        appItem.submenu = appMenu;
        app.mainMenu = menu;
        __attribute__((objc_precise_lifetime)) ConnectWindow *delegate = [ConnectWindow new];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
