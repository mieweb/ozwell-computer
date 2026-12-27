#import <AppKit/AppKit.h>

int main(void) {
    @autoreleasepool {
        NSURL *command = [[NSBundle mainBundle] URLForResource:@"Connect" withExtension:@"command"];
        // Terminal opens the bundled script in a visible session with a TTY for Neb's
        // sharing checklist. No Apple events, shell command strings or elevation.
        NSTask *open = [[NSTask alloc] init];
        open.executableURL = [NSURL fileURLWithPath:@"/usr/bin/open"];
        open.arguments = @[@"-b", @"com.apple.Terminal", command.path];
        NSError *error = nil;
        if ([open launchAndReturnError:&error]) {
            [open waitUntilExit];
            if (open.terminationStatus == 0) return 0;
        }
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = @"Could not open Terminal";
        alert.informativeText = @"Open the Connect Neb disk image and try again.";
        [alert runModal];
        return 1;
    }
}
