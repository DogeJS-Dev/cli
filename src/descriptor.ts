/**
 * The multisig descriptor file ("dogejs-multisig" version 2) is defined and validated by `@dogejs/core`.
 * It reads the older command-line version 1 and the browser tools' "dogejs-multisig-descriptor" version 1 too.
 * This module only maps core's errors to exit codes.
 */
import {
  type MultisigDescriptor, type Network, DogeError, createMultisigDescriptor, parseMultisigDescriptor, serializeMultisigDescriptor,
} from '@dogejs/core';
import { fileError } from './txfile.js';

export type Descriptor = MultisigDescriptor;

export function makeDescriptor(network: Network, m: number, publicKeys: Uint8Array[]): Descriptor {
  return createMultisigDescriptor({ network, m, publicKeys });
}

export const descriptorText = (d: Descriptor): string => serializeMultisigDescriptor(d);

export function parseDescriptor(text: string, network?: Network): Descriptor {
  try {
    return parseMultisigDescriptor(text, network ? { network } : {});
  } catch (e) {
    if (e instanceof DogeError) return fileError(e, 'multisig descriptor');
    throw e;
  }
}
