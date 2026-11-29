// Prints an invite code.
//   npm run code -- <public-ip> [port]
//   npm run code                       (uses config.json / env vars; IP auto-detected)
//   npm run code -- --local            (code for testing on this machine)
//   npm run code -- --lan              (code for devices on your Wi-Fi/LAN)

import { encodeInvite, decodeInvite } from './invite.js';
import { config, codePort } from './config.js';
import { detectPublicIp, lanIp } from './net-info.js';

const args = process.argv.slice(2);
const local = args.includes('--local');
const lanFlag = args.includes('--lan');
const [ipArg, portArg] = args.filter((a) => a !== '--local' && a !== '--lan');

const ip = local ? '127.0.0.1' : lanFlag ? lanIp() : ipArg || config.publicIp || (await detectPublicIp());
const port = portArg ? parseInt(portArg, 10) : local || lanFlag ? config.port : codePort(config);

if (!ip || !port) {
  if (lanFlag && !ip) console.error('Error: could not detect a LAN IP (offline or no network adapter).');
  console.log('Usage: npm run code -- <public-ip> [port]');
  console.log('       npm run code                (config.json / env vars, IP auto-detected)');
  console.log('       npm run code -- --local     (code for testing on this machine)');
  console.log('       npm run code -- --lan       (code for devices on your Wi-Fi/LAN)');
  process.exit(1);
}

try {
  const code = encodeInvite(ip, port);
  console.log(`Invite code for ${ip}:${port}${local ? ' (local testing)' : ''}:`);
  console.log(`  ${code}`);
  const back = decodeInvite(code);
  console.log(`  verify: ${back.ip}:${back.port}`);
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
