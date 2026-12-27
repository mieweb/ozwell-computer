// The invitation is private data in a temporary file. Display its validated
// destination before the CLI presents the owner's sharing choices.
import { readPairingLinkFile } from './dist/neb/pairing.js';

try {
  const pairing = readPairingLinkFile(process.argv[3]);
  process.stdout.write('Connecting Neb to ' + pairing.origin + '\n');
} catch {
  process.stderr.write('This download needs a valid invitation from Add device in Orchestrator.\n');
  process.exit(1);
}
await import('./dist/neb/cli.js');
