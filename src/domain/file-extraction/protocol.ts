import { isRecord } from '../../shared/lib/records.js';
import type { FileExtractionOptions, FileExtractionOutcome } from './types.js';

export type SerializableFileExtractionOptions = Omit<FileExtractionOptions, 'signal'>;

export interface ConvertRequest {
  type: 'convert';
  id: number;
  filePath: string;
  options: SerializableFileExtractionOptions;
}

export interface ShutdownRequest {
  type: 'shutdown';
}

export type WorkerRequest = ConvertRequest | ShutdownRequest;

export interface WorkerReply {
  type: 'result';
  id: number;
  result: FileExtractionOutcome;
  rssMB?: number | null;
}

export function isWorkerRequest(value: unknown): value is WorkerRequest {
  if (!isRecord(value)) return false;
  if (value.type === 'shutdown') return true;
  return value.type === 'convert'
    && typeof value.id === 'number'
    && typeof value.filePath === 'string'
    && isRecord(value.options);
}

export function isWorkerReply(value: unknown): value is WorkerReply {
  return isRecord(value)
    && value.type === 'result'
    && typeof value.id === 'number'
    && isRecord(value.result)
    && (value.rssMB === undefined || value.rssMB === null || typeof value.rssMB === 'number');
}
