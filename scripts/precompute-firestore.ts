/** Server-only worker: never import firebase-admin into the mobile bundle. */
import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { applicationDefault, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import type { DocumentReference } from 'firebase-admin/firestore';
import { processSession } from './firestorePrecompute';

async function main() {
  const { values } = parseArgs({ options: {
    project: { type: 'string', default: process.env.GOOGLE_CLOUD_PROJECT },
    credentials: { type: 'string' },
    api: { type: 'string', default: 'http://127.0.0.1:8000' },
    limit: { type: 'string', default: '50' },
    interval: { type: 'string', default: '60' },
    once: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    backfill: { type: 'boolean', default: false },
  } });
  const limit = Number(values.limit);
  const interval = Number(values.interval);
  if (!values.project || !Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isInteger(interval) || interval < 30) {
    throw new Error('Indica --project, --limit entre 1 y 100 y --interval >= 30 segundos.');
  }
  const configuredPath = values.credentials ?? process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (configuredPath) {
    if (!existsSync(configuredPath)) {
      throw new Error(`No existe el archivo de credenciales: ${configuredPath}`);
    }
    process.env.GOOGLE_APPLICATION_CREDENTIALS = configuredPath;
  } else {
    const adcPath = join(
      process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'),
      'gcloud', 'application_default_credentials.json',
    );
    if (!existsSync(adcPath)) {
      throw new Error(
        'Faltan credenciales de Google Application Default Credentials. ' +
        'Ejecuta `gcloud auth application-default login`, usa --credentials con un ' +
        'JSON de servicio fuera del repositorio o configura GOOGLE_APPLICATION_CREDENTIALS.',
      );
    }
  }
  const apiUrl = new URL(values.api!);
  if (apiUrl.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost'].includes(apiUrl.hostname)) {
    throw new Error(
      'Por seguridad, el trabajador debe ejecutarse junto al modelo y usar HTTP de loopback.',
    );
  }
  const health = await fetch(`${apiUrl.origin}/health`, { signal: AbortSignal.timeout(15000) });
  if (!health.ok) throw new Error('La API ONNX no está lista.');
  const info = await health.json();
  const revision = info.runtime?.modelRevision;
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
    throw new Error('La API debe informar runtime.modelRevision. Reiníciala con el código actualizado.');
  }
  const db = getFirestore(initializeApp({
    credential: applicationDefault(), projectId: values.project,
  }));
  const controller = new AbortController();
  const options = {
    apiUrl: apiUrl.origin, revision, dryRun: values['dry-run']!, signal: controller.signal,
  };
  const query = db.collection('sessions').orderBy('updated_at', 'desc').limit(limit);
  console.log(`Modelo: ${revision}. Ventana: ${limit} sesiones. Dry run: ${options.dryRun}.`);
  if (values.once) {
    try {
      const sessions = await query.get();
      let failures = 0;
      for (const session of sessions.docs) {
        try {
          console.log(session.ref.path, await processSession(db, session.ref, options));
        } catch (error) {
          failures += 1;
          console.error(
            `No se pudo preprocesar ${session.ref.path}:`,
            error instanceof Error ? error.message : error,
          );
        }
      }
      if (failures > 0) process.exitCode = 1;
    } finally {
      await db.terminate();
    }
    return;
  }

  // Listener for session events + bounded reconciliation for subcollection-only
  // writes (Firestore parent snapshots do not notify on child changes).
  const pending = new Map<string, DocumentReference>();
  const dirty = new Map<string, DocumentReference>();
  let watched: DocumentReference[] = [];
  let draining = false;
  let initialSnapshot = true;
  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (pending.size && !controller.signal.aborted) {
        const [key, ref] = pending.entries().next().value!;
        pending.delete(key);
        try {
          const stats = await processSession(db, ref, options);
          console.log(ref.path, stats);
          if (stats.pending > 0) dirty.set(key, ref);
          else dirty.delete(key);
        } catch (error) {
          dirty.set(key, ref);
          if (!controller.signal.aborted) {
            console.error('No se pudo preprocesar una sesión:', error instanceof Error ? error.message : error);
          }
        }
      }
    } finally {
      draining = false;
    }
  };
  const enqueue = (refs: DocumentReference[]) => {
    for (const ref of refs) pending.set(ref.path, ref);
    void drain();
  };
  const unsubscribe = query.onSnapshot((snapshot) => {
    watched = snapshot.docs.map((doc) => doc.ref);
    for (const change of snapshot.docChanges().filter((item) => item.type === 'removed')) {
      pending.delete(change.doc.ref.path);
      dirty.delete(change.doc.ref.path);
    }
    const changes = snapshot.docChanges().filter((change) => change.type !== 'removed');
    if (initialSnapshot) {
      initialSnapshot = false;
      if (values.backfill) enqueue(watched);
      return;
    }
    enqueue(changes.map((change) => change.doc.ref));
  }, (error) => {
    console.error('No se pudo escuchar Firestore:', error.message);
    stop();
    process.exitCode = 1;
  });
  const timer = setInterval(() => enqueue([...dirty.values()]), interval * 1000);
  const stop = () => {
    controller.abort();
    unsubscribe();
    clearInterval(timer);
    pending.clear();
    void db.terminate();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
