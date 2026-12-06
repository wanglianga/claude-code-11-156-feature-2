/**
 * IndexedDB 实验存储。
 *
 * 持久化内容：
 * - 实验定义（NetDefinition）：图结构、容量、初始标记。编辑图只改变下一次“新实验定义”，
 *   不回改已保存运行的历史。
 * - 运行快照（RunState）：当前标记与已提交的原子步。
 *   撤一步恢复整批标记快照（在 engine 中完成），存储层只负责落盘。
 *
 * 所有写操作都是整数/结构化克隆可序列化的纯数据，无浮点。
 */

import { NetDefinition, RunState } from './engine';
import { JobSimState } from './jobs';

export interface ExperimentRecord {
  /** 与 NetDefinition.id 相同，主键 */
  id: string;
  /** 已提交实验定义（run 对应的数据版本） */
  def: NetDefinition;
  /** 编辑中的图定义草稿；仅在下一次“开始新实验”时生效，不回改已保存运行 */
  draftDef?: NetDefinition;
  run: RunState;
  /** 有时长作业队列的完整调度快照（代号/计数器/剩余时刻均可恢复） */
  job?: JobSimState;
  createdAt: number;
  updatedAt: number;
}

const DB_NAME = 'wmn-lab-db';
const DB_VERSION = 1;
const STORE = 'experiments';

let dbPromise: Promise<IDBDatabase> | null = null;

/** 允许测试注入 fake-indexeddb */
export function openDatabase(idbFactory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = idbFactory.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

/** 测试之间重置连接缓存 */
export function _resetDatabaseConnection(): void {
  dbPromise = null;
}

function tx<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDatabase().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        const request = fn(transaction.objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
  );
}

export const experimentStore = {
  async save(record: ExperimentRecord): Promise<void> {
    await tx('readwrite', (store) => store.put(record));
  },

  async load(id: string): Promise<ExperimentRecord | undefined> {
    return tx('readonly', (store) => store.get(id) as IDBRequest<ExperimentRecord | undefined>);
  },

  async list(): Promise<ExperimentRecord[]> {
    return tx('readonly', (store) => store.getAll() as IDBRequest<ExperimentRecord[]>);
  },

  async remove(id: string): Promise<void> {
    await tx('readwrite', (store) => store.delete(id));
  },

  async clear(): Promise<void> {
    await tx('readwrite', (store) => store.clear());
  },
};
