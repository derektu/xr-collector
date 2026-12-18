import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_ROUTES, type FileSubmissionResponse } from '../../../shared/api/api-routes.js';
import type { DocumentStatus } from '../../../shared/documents/document-types.js';
import { fileExtensionOf, isSupportedFileExtension, MAX_FILE_BYTES } from '../../../shared/files/file-limits.js';
import { CollectorError } from '../../../shared/lib/collector-error.js';
import type { ProvidedFileCapturer } from '../../../domain/sources/index.js';
import type { ProvidedDocumentSaver } from '../../../domain/vault/index.js';
import { serve } from '../api-route.js';
import { requestErrorStatus } from '../error-status.js';
import { requestedStatus } from './query-params.js';

export interface FileRouteOptions {
  documents: ProvidedDocumentSaver;
  providedFile: ProvidedFileCapturer;
  closing: AbortSignal;
}

function sanitizeFileName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CollectorError('invalid_request', '請提供檔名（fileName）。');
  }
  const trimmed = raw.trim();
  const base = path.basename(trimmed.replaceAll('\\', '/'));
  if (!base || base === '.' || base === '..') {
    throw new CollectorError('invalid_request', '檔名無效。');
  }
  return base;
}

function assertSupportedExtension(fileName: string): void {
  const ext = fileExtensionOf(fileName);
  if (!isSupportedFileExtension(ext)) {
    throw new CollectorError('unsupported_format', `不支援的檔案格式（.${ext || '無副檔名'}）。`);
  }
}

export async function registerFileRoutes(app: FastifyInstance, options: FileRouteOptions): Promise<void> {
  const { documents, providedFile, closing } = options;

  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => {
      done(null, body);
    });

    scope.setErrorHandler((error, _request, reply) => {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      const status = requestErrorStatus(error);
      if (code === 'FST_ERR_CTP_BODY_TOO_LARGE' || status === 413) {
        throw new CollectorError('file_too_large', '檔案大小超過 50 MB 上限。');
      }
      if (status === 415) {
        void reply.status(415).send({
          error: { code: 'invalid_request', message: '請以 application/octet-stream 上傳檔案內容，並以 fileName 參數提供檔名。' },
        });
        return;
      }
      throw error;
    });

    serve(scope, API_ROUTES.submitFile, async (
      request: FastifyRequest<{ Body: unknown; Querystring: Record<string, unknown> }>,
      reply,
    ): Promise<FileSubmissionResponse> => {
      if (!Buffer.isBuffer(request.body)) {
        throw Object.assign(new Error('Unsupported Media Type'), { statusCode: 415 });
      }

      const disconnect = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) disconnect.abort();
      };
      reply.raw.once('close', onClose);
      const signal = AbortSignal.any([closing, disconnect.signal]);

      try {
        const fileName = sanitizeFileName(request.query.fileName);
        const status: DocumentStatus = request.query.status === undefined ? 'published' : requestedStatus(request.query.status);
        if (request.body.byteLength > MAX_FILE_BYTES) {
          throw new CollectorError('file_too_large', `檔案大小超過 50 MB 上限（${request.body.byteLength} bytes）。`);
        }
        if (request.body.byteLength === 0) {
          throw new CollectorError('no_extractable_text', '這份檔案是空的，沒有可擷取的文字內容。');
        }
        assertSupportedExtension(fileName);
        const scratch = await mkdtemp(path.join(tmpdir(), 'xr-file-upload-'));
        const tempPath = path.join(scratch, 'upload.bin');
        try {
          await writeFile(tempPath, request.body);
          const captured = await providedFile.capture({ fileName, filePath: tempPath, sizeBytes: request.body.byteLength }, signal);
          return await saveCaptured(documents, captured, status);
        } finally {
          await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
        }
      } finally {
        reply.raw.removeListener('close', onClose);
      }
    });
  });
}

async function saveCaptured(
  documents: ProvidedDocumentSaver,
  captured: Awaited<ReturnType<ProvidedFileCapturer['capture']>>,
  status: DocumentStatus,
): Promise<FileSubmissionResponse> {
  const detail = captured.warnings.length > 0 ? captured.warnings.join(', ') : undefined;
  const saved = await documents.saveProvided(captured.document, status, detail ? { detail } : {});
  if (saved.outcome === 'created' && captured.warnings.length > 0) {
    return { ...saved, warnings: captured.warnings };
  }
  return saved;
}
