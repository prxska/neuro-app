export interface SummaryJob {
  jobId: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  completedRounds: number;
  totalRounds: number;
  summaries: unknown[];
  result?: unknown;
  error?: string;
}

class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function aborted(): Error {
  const error = new Error('Consulta cancelada; el trabajo continúa en el servidor.');
  error.name = 'AbortError';
  return error;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    const cancel = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

async function requestJob(
  url: string, body: unknown, signal?: AbortSignal, headers: Record<string, string> = {},
): Promise<SummaryJob> {
  if (signal?.aborted) throw aborted();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(cancel, 15000);
  try {
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await response.json();
    if (!response.ok) {
      throw new ApiError(
        typeof data?.error === 'string' ? data.error : `La API respondió HTTP ${response.status}.`,
        response.status,
      );
    }
    if (
      !data || typeof data.jobId !== 'string' || !/^[a-f0-9]{32}$/.test(data.jobId) ||
      !['queued', 'running', 'completed', 'failed'].includes(data.status) ||
      !Number.isInteger(data.totalRounds) || data.totalRounds < 1 || data.totalRounds > 24 ||
      !Number.isInteger(data.completedRounds) || data.completedRounds < 0 ||
      data.completedRounds > data.totalRounds || !Array.isArray(data.summaries) ||
      data.summaries.length !== data.completedRounds
    ) {
      throw new ApiError('La API devolvió un estado de trabajo inválido.', 422);
    }
    return data as SummaryJob;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}

export async function runSummaryJob(
  baseUrl: string,
  payload: unknown,
  options: {
    signal?: AbortSignal;
    onProgress?: (job: SummaryJob) => void;
    headers?: Record<string, string>;
  } = {},
): Promise<unknown> {
  const endpoint = `${baseUrl.replace(/\/$/, '')}/api/summary-jobs`;
  const deadline = Date.now() + 60 * 60 * 1000;
  let job: SummaryJob | undefined;
  let failures = 0;
  while (Date.now() < deadline) {
    try {
      job = await requestJob(job ? `${endpoint}/${job.jobId}` : endpoint,
        job ? undefined : payload, options.signal, options.headers);
      failures = 0;
    } catch (error) {
      if (options.signal?.aborted) throw aborted();
      if (error instanceof ApiError && error.status < 500) throw error;
      failures += 1;
      if (failures >= 3) {
        throw new Error(
          'Se perdió la conexión con la IA. Vuelve a pulsar Generar resumen para recuperar el trabajo.',
        );
      }
      await wait(5000, options.signal);
      continue;
    }
    if (options.signal?.aborted) throw aborted();
    options.onProgress?.(job);
    if (job.status === 'completed') return job.result;
    if (job.status === 'failed') throw new Error(job.error || 'La generación no pudo completarse.');
    await wait(5000, options.signal);
  }
  throw new Error('La consulta alcanzó el límite de una hora. Puedes volver a consultar el trabajo.');
}
