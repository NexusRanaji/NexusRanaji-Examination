import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import bcrypt from 'bcryptjs';

const MAX_WORKERS = Math.max(2, Math.min(8, os.cpus().length || 4));
const MAX_PENDING_TASKS = 2000;
const TASK_TIMEOUT_MS = 60000;

const WORKER_CODE = `
const { parentPort } = require('node:worker_threads');
const bcrypt = require('bcryptjs');

parentPort.on('message', (msg) => {
  const { id, op, a, b } = msg;
  try {
    const result = op === 'compare'
      ? bcrypt.compareSync(a, b)
      : bcrypt.hashSync(a, b);
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : 'bcrypt error' });
  }
});
`;

interface PendingTask {
  workerIdx: number;
  timer: NodeJS.Timeout;
  resolve: (val: any) => void;
  reject: (err: Error) => void;
}

class BcryptWorkerPool {
  private workers: Worker[] = [];
  private nextWorkerIdx = 0;
  private nextTaskId = 1;
  private pending = new Map<number, PendingTask>();
  private disabled = false;

  private failWorkerTasks(workerIdx: number, reason: string): void {
    for (const [id, task] of this.pending.entries()) {
      if (task.workerIdx === workerIdx) {
        clearTimeout(task.timer);
        this.pending.delete(id);
        task.reject(new Error(reason));
      }
    }
  }

  private ensureWorkers(): boolean {
    if (this.disabled) return false;
    if (this.workers.length > 0) return true;
    try {
      // Ensure worker can resolve bcryptjs from project root
      const req = createRequire(import.meta.url);
      req.resolve('bcryptjs');

      for (let i = 0; i < MAX_WORKERS; i++) {
        const workerIdx = i;
        const w = new Worker(WORKER_CODE, { eval: true });
        w.unref();
        w.on('message', (msg: { id: number; ok: boolean; result?: any; error?: string }) => {
          const task = this.pending.get(msg.id);
          if (!task) return;
          clearTimeout(task.timer);
          this.pending.delete(msg.id);
          if (msg.ok) task.resolve(msg.result);
          else task.reject(new Error(msg.error || 'bcrypt worker error'));
        });
        w.on('error', (err) => {
          this.disabled = true;
          this.failWorkerTasks(workerIdx, err?.message || 'bcrypt worker error');
        });
        w.on('exit', (code) => {
          if (code !== 0) {
            this.disabled = true;
            this.failWorkerTasks(workerIdx, `bcrypt worker exited with code ${code}`);
          }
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
    if (this.pending.size >= MAX_PENDING_TASKS) {
      return Promise.reject(new Error('Password verification queue is busy; please retry.'));
    }
    if (!this.ensureWorkers() || this.workers.length === 0) {
      return op === 'compare' ? bcrypt.compare(a, String(b)) : bcrypt.hash(a, Number(b));
    }
    const id = this.nextTaskId++;
    const workerIdx = this.nextWorkerIdx % this.workers.length;
    const worker = this.workers[workerIdx];
    this.nextWorkerIdx = (this.nextWorkerIdx + 1) % this.workers.length;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error('Password verification timed out.'));
        }
      }, TASK_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, { workerIdx, timer, resolve, reject });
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
