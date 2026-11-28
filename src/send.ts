/** Broadcasting that is safe to repeat: the same signed transaction can be offered twice without harm. */
import { type Transaction } from '@dogejs/core';
import { type ChainBackend, BackendError } from '@dogejs/backends';

export type SendResult = 'accepted' | 'already-known';

const ALREADY = /already|known|in block ?chain|txn-already|duplicate/i;

/**
 * Sends `hex`. If the node says it already has the transaction (mempool or chain), that counts as
 * success: it is the same transaction with the same inputs, so nothing can be paid twice.
 */
export async function broadcastOnce(backend: ChainBackend, hex: string, txid: string): Promise<SendResult> {
  try {
    const id = await backend.broadcastTransaction(hex);
    if (id !== txid) throw new BackendError('BAD_RESPONSE', 'The backend returned a different txid than the transaction that was sent.');
    return 'accepted';
  } catch (e) {
    if (e instanceof BackendError && e.code === 'REJECTED' && ALREADY.test(e.message)) return 'already-known';
    if (e instanceof BackendError && e.code === 'REJECTED' && (await isKnown(backend, txid))) return 'already-known';
    throw e;
  }
}

/** True if the backend knows the transaction (mempool or chain). False when it does not or cannot tell. */
export async function isKnown(backend: ChainBackend, txid: string): Promise<boolean> {
  try {
    return (await backend.getTransaction(txid)) !== null;
  } catch {
    return false;
  }
}

/**
 * Looks up every input of `tx` with the backend's `getUtxo` (when it has one). Returns the first input that the
 * server says is already spent by ANOTHER transaction (it names the spender). Inputs that the server cannot judge
 * (unknown, spender not named, lookup failed, or no `getUtxo`) are not a reason to refuse: the node decides at
 * broadcast time. An input spent by `selfTxid` itself (already in the mempool or chain) is not a conflict.
 */
export async function checkInputsUnspent(
  backend: ChainBackend, tx: Transaction, selfTxid: string, signal?: AbortSignal,
): Promise<{ input: number; outpoint: string; by: string } | null> {
  if (!backend.getUtxo) return null;
  for (const [i, inp] of tx.inputs.entries()) {
    let r;
    try {
      r = await backend.getUtxo(inp.txid, inp.vout, signal ? { signal } : {});
    } catch (e) {
      if (e instanceof BackendError) return null; // the lookup is a courtesy; the broadcast itself reports real problems
      throw e;
    }
    if (r.state === 'spent' && r.spentBy && r.spentBy.txid !== selfTxid) {
      return { input: i, outpoint: `${inp.txid}:${inp.vout}`, by: r.spentBy.txid };
    }
  }
  return null;
}


