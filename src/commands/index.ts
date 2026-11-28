import type { CommandDef } from '../args.js';
import { addressCheck } from './address.js';
import { broadcastCmd } from './broadcast.js';
import { buildCmd } from './build.js';
import { decodeCmd } from './decode.js';
import { keyAddress, keyNew } from './key.js';
import { messageSign, messageVerify } from './message.js';
import { multisigCombine, multisigCreate, multisigSign } from './multisig.js';
import { payoutCmd } from './payout.js';
import { psbtCombine, psbtConvert, psbtCreate, psbtExtract, psbtFinalize, psbtInspect, psbtSign } from './psbt.js';
import { balance, utxos } from './query.js';
import { signCmd } from './sign.js';
import { sweepCmd } from './sweep.js';
import { watchCmd } from './watch.js';

export const COMMANDS: CommandDef[] = [
  keyNew, keyAddress, addressCheck, messageSign, messageVerify, balance, utxos, payoutCmd, sweepCmd,
  buildCmd, signCmd, broadcastCmd, decodeCmd, multisigCreate, multisigSign, multisigCombine,
  psbtCreate, psbtConvert, psbtInspect, psbtSign, psbtCombine, psbtFinalize, psbtExtract, watchCmd,
];
