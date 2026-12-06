import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import bcrypt from 'bcryptjs';

const MAX_WORKERS = Math.max(2, Math.min(8, os.cpus().length || 4));

const WORKER_CODE = `
const { parentPort } = require('node:worker_threads');
const bcrypt = require('bcryptjs');

parentPort.on('message', async (msg) => {
  const { id, op, a, b } = msg;
  try {
    const result = op === 'compare'
      ? await bcrypt.compare(a, b)
      : await bcrypt.hash(a, b);
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : 'bcrypt error' });
  }
});
`;

interface PendingTask {
  resolve: (val: any) => void;
  reject: (err: Error) => void;
}

class BcryptWorkerPool {
  private workers: Worker[] = [];
  private nextWorkerIdx = 0;
  private nextTaskId = 1;
  private pending = new Map<number, PendingTask>();
  private disabled = false;

  private ensureWorkers(): boolean {
    if (this.disabled) return false;
    if (this.workers.length > 0) return true;
    try {
      // Ensure worker can resolve bcryptjs from project root
      const req = createRequire(import.meta.url);
      req.resolve('bcryptjs');

      for (let i = 0; i < MAX_WORKERS; i++) {
        const w = new Worker(WORKER_CODE, { eval: true });
        w.unref();
        w.on('message', (msg: { id: number; ok: boolean; result?: any; error?: string }) => {
          const task = this.pending.get(msg.id);
          if (!task) return;
          this.pending.delete(msg.id);
          if (msg.ok) task.resolve(msg.result);
          else task.reject(new Error(msg.error || 'bcrypt worker error'));
        });
        w.on('error', () => {
          this.disabled = true;
        });
        this.workers.push(w);
      }
      return true;
    } catch {
      this.disabled = true;
      return false;
    }
  }

  public run(op: 'compare' | 'hash', a: string, b: string | number): Promise<any> {
    if (!this.ensureWorkers() || this.workers.length === 0) {
      return op === 'compare' ? bcrypt.compare(a, String(b)) : bcrypt.hash(a, Number(b));
    }
    const id = this.nextTaskId++;
    const worker = this.workers[this.nextWorkerIdx % this.workers.length];
    this.nextWorkerIdx = (this.nextWorkerIdx + 1) % this.workers.length;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, op, a, b });
    });
  }
}

const pool = new BcryptWorkerPool();

export function comparePasswordAsync(plain: string, hash: string): Promise<boolean> {
  return pool.run('compare', plain, hash);
}

export function hashPasswordAsync(plain: string, rounds = 12): Promise<string> {
  return pool.run('hash', plain, rounds);
}
