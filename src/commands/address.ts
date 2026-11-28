import { NETWORKS, decodeAddress, getNetwork } from '@dogejs/core';
import { type CommandDef, str } from '../args.js';
import { toHex } from '../hex.js';
import { Out } from '../io.js';
import { EXIT, usageError } from '../types.js';

export const addressCheck: CommandDef = {
  name: 'address check',
  summary: 'Check an address: checksum, type and network. Exit 0 if valid, 1 if not.',
  usage: 'dogejs address check ADDRESS [--network NAME] [--json]',
  positionals: { min: 1, max: 1 },
  options: [{ name: 'network', type: 'string', arg: 'NAME', desc: 'Require this network (mainnet, testnet or regtest). Without it any network is accepted and reported.' }],
  examples: ['dogejs address check nXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX --network testnet'],
  async run(ctx, a) {
    const out = new Out(ctx, a);
    const addr = a.positionals[0] as string;
    const want = str(a, 'network');
    if (want !== undefined && !NETWORKS.some((n) => n.name === want)) throw usageError('--network must be mainnet, testnet or regtest.');
    try {
      const d = decodeAddress(addr, want ? getNetwork(want as 'mainnet') : undefined);
      out.info(`Valid ${d.type === 'p2pkh' ? 'P2PKH' : 'P2SH'} address.`);
      out.info(`Network:  ${d.networks.map((n) => n.name).join(' or ')}`);
      out.info(`Hash160:  ${toHex(d.hash)}`);
      out.done({ valid: true, address: addr, type: d.type, networks: d.networks.map((n) => n.name), hash160: toHex(d.hash) });
      return EXIT.OK;
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'INVALID';
      const msg = e instanceof Error ? e.message : 'invalid';
      out.info(`Not valid: ${msg}`);
      out.done({ valid: false, address: addr, reason: code, message: msg });
      return EXIT.FAILURE;
    }
  },
};
