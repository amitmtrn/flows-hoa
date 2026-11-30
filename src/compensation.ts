import type { Action } from '@codeinkit/flows';
import { defineHoa } from './hoa';
import { abortReason, cloner, messageOf, nameOf, now, report } from './internal';

export interface CompensationStep {
  action: Action;
  /** reverts `action`. Runs only when a later step fails */
  undo?: Action;
}

/** Added as `compensation` to the input of every undo. */
export interface CompensationInfo {
  failedAction: string;
  message: string;
  code: string;
}

/** Attached as `compensation` to the rethrown error (when it is an object). */
export interface CompensationResult {
  /** names of the undo actions that ran, in the order they ran */
  undone: string[];
  /** undo actions that threw */
  failed: Array<{ action: string; message: string }>;
}

/**
 * Saga-style sequence. Runs the steps in order, each one gets the previous step's output.
 * When step k throws (or `ctx.signal` is aborted before it), the `undo` of every completed step
 * runs in reverse order with `{ ...outputOfThatStep, compensation: { failedAction, message, code } }`
 * and a `ctx` without a signal (an undo is never cancelled). An undo that throws does not stop
 * the others. Then the original error is rethrown with `compensation: { undone, failed }` attached.
 *
 * A step must return an object and cannot return `$$.jump` (nor `$$.done`, except the last step).
 */
export function withCompensation<D = any, R = any>(steps: ReadonlyArray<CompensationStep>): Action<D, R> {
  if (!Array.isArray(steps) || steps.length < 1) {
    throw new Error('withCompensation: steps must be an array with at least one step');
  }
  const list: CompensationStep[] = steps.map((step, k) => {
    if (!step || typeof step.action !== 'function') {
      throw new Error(`withCompensation: step ${k} needs an action function`);
    }
    if (step.undo !== undefined && typeof step.undo !== 'function') {
      throw new Error(`withCompensation: the undo of step ${k} must be a function`);
    }
    return { action: step.action, undo: step.undo };
  });

  const hoa: Action = async (data, unsafe, ctx) => {
    const clone = cloner(ctx);
    const signal = ctx && ctx.signal;
    const completed: Array<{ step: CompensationStep; output: any }> = [];
    let current: any = clone(data);

    for (let k = 0; k < list.length; k++) {
      const step = list[k];
      let failure: { error: unknown } | undefined;

      if (signal && signal.aborted) {
        failure = { error: abortReason(signal) };
      } else {
        const start = now(unsafe);
        try {
          const output: any = await step.action(current, unsafe, ctx);
          if (output === null || typeof output !== 'object') {
            throw new Error(`withCompensation: step ${k} (${nameOf(step.action)}) returned "${output}" instead of an object`);
          }
          if (output.$$ && output.$$.jump) {
            throw new Error(`withCompensation: step ${k} (${nameOf(step.action)}) returned $$.jump, which is not supported inside withCompensation`);
          }
          if (output.$$ && output.$$.done && k < list.length - 1) {
            throw new Error(`withCompensation: step ${k} (${nameOf(step.action)}) returned $$.done, only the last step may do that`);
          }
          report(ctx, { wrapper: 'withCompensation', inner: step.action, attempt: 1, outcome: 'success', durationMs: now(unsafe) - start });
          // keep a copy for the undo: later steps receive `output` itself and may change it
          completed.push({ step, output: clone(output) });
          current = output;
        } catch (error) {
          report(ctx, { wrapper: 'withCompensation', inner: step.action, attempt: 1, outcome: 'error', error, durationMs: now(unsafe) - start });
          failure = { error };
        }
      }

      if (failure) {
        const error: any = failure.error;
        const info: CompensationInfo = {
          failedAction: nameOf(step.action),
          message: messageOf(error),
          code: (error && error.code) ?? 'error',
        };
        const undoCtx = ctx ? { ...ctx, signal: undefined } : undefined;
        const result: CompensationResult = { undone: [], failed: [] };

        for (let j = completed.length - 1; j >= 0; j--) {
          const undo = completed[j].step.undo;
          if (!undo) continue;
          const start = now(unsafe);
          try {
            await undo({ ...completed[j].output, compensation: info }, unsafe, undoCtx);
            report(ctx, { wrapper: 'withCompensation', inner: undo, attempt: 1, outcome: 'success', durationMs: now(unsafe) - start });
            result.undone.push(nameOf(undo));
          } catch (undoError) {
            report(ctx, { wrapper: 'withCompensation', inner: undo, attempt: 1, outcome: 'error', error: undoError, durationMs: now(unsafe) - start });
            result.failed.push({ action: nameOf(undo), message: messageOf(undoError) });
          }
        }

        if (error !== null && typeof error === 'object') {
          try {
            error.compensation = result;
          } catch (e) {
            // a frozen error keeps going without the summary
          }
        }
        throw error;
      }
    }

    return current;
  };

  const inner: Action[] = [];
  const roles: string[] = [];
  for (const step of list) {
    inner.push(step.action);
    roles.push('step');
    if (step.undo) {
      inner.push(step.undo);
      roles.push('undo');
    }
  }

  return defineHoa(hoa, { wrapper: 'withCompensation', inner, roles }) as Action<D, R>;
}
