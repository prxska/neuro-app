import AsyncStorage from '@react-native-async-storage/async-storage';

export const DASHBOARD_SESSION_KEY = 'user_session';

export interface DashboardSession {
  email: string;
  role: 'Especialista';
  isLoggedIn: true;
  accessToken: string;
  idToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface CognitoAuthenticationResult {
  AccessToken?: string;
  IdToken?: string;
  RefreshToken?: string;
  ExpiresIn?: number;
}

interface CognitoResponse {
  AuthenticationResult?: CognitoAuthenticationResult;
  ChallengeName?: string; // <-- NUEVO
  Session?: string;       // <-- NUEVO
  __type?: string;
  message?: string;
  Message?: string;
}

function requiredEnv(name: string, value: string | undefined): string {
  if (!value?.trim()) {
    throw new Error(`Falta configurar ${name} en el entorno del dashboard.`);
  }
  return value.trim();
}

function cognitoConfig() {
  const region = requiredEnv(
    'EXPO_PUBLIC_AWS_REGION',
    process.env.EXPO_PUBLIC_AWS_REGION,
  );
  const clientId = requiredEnv(
    'EXPO_PUBLIC_COGNITO_CLIENT_ID',
    process.env.EXPO_PUBLIC_COGNITO_CLIENT_ID,
  );
  return {
    region,
    clientId,
    url: `https://cognito-idp.${region}.amazonaws.com/`,
  };
}

function apiUrl(path: string): string {
  const base = requiredEnv(
    'EXPO_PUBLIC_API_URL',
    process.env.EXPO_PUBLIC_API_URL,
  ).replace(/\/+$/, '');
  return `${base}/${path.replace(/^\/+/, '')}`;
}

async function cognitoRequest(
  target: string,
  body: Record<string, unknown>,
): Promise<CognitoResponse> {
  const config = cognitoConfig();
  const response = await fetch(config.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-amz-json-1.1',
      'X-Amz-Target': `AWSCognitoIdentityProviderService.${target}`,
    },
    body: JSON.stringify(body),
  });
  const result = (await response.json()) as CognitoResponse;
  if (!response.ok) {
    throw new Error(
      result.message ?? result.Message ?? 'Cognito no pudo autenticar al usuario.',
    );
  }
  return result;
}

function toDashboardSession(
  email: string,
  result: CognitoAuthenticationResult,
  refreshToken?: string,
): DashboardSession {
  if (!result.AccessToken || !result.IdToken) {
    throw new Error('Cognito no devolvió los tokens de autenticación.');
  }
  return {
    email,
    role: 'Especialista',
    isLoggedIn: true,
    accessToken: result.AccessToken,
    idToken: result.IdToken,
    refreshToken: result.RefreshToken ?? refreshToken ?? '',
    expiresAt: Date.now() + (result.ExpiresIn ?? 3600) * 1000,
  };
}

export async function signInSpecialist(
  email: string,
  password: string,
): Promise<DashboardSession> {
  const { clientId } = cognitoConfig();
  
  let response = await cognitoRequest('InitiateAuth', {
    AuthFlow: 'USER_PASSWORD_AUTH',
    ClientId: clientId,
    AuthParameters: {
      USERNAME: email.trim(),
      PASSWORD: password,
    },
  });

  // 🔥 NUEVO: Manejo del desafío NEW_PASSWORD_REQUIRED
  if (response.ChallengeName === 'NEW_PASSWORD_REQUIRED') {
    console.log('Manejando desafío NEW_PASSWORD_REQUIRED...');
    response = await cognitoRequest('RespondToAuthChallenge', {
      ChallengeName: 'NEW_PASSWORD_REQUIRED',
      ClientId: clientId,
      Session: response.Session,
      ChallengeResponses: {
        USERNAME: email.trim(),
        NEW_PASSWORD: password, // Usamos la misma contraseña para salir del bucle
      },
    });
  }

  const session = toDashboardSession(
    email.trim(),
    response.AuthenticationResult ?? {},
  );

  // El endpoint valida en servidor que el usuario pertenezca al grupo Specialist.
  const access = await fetch(apiUrl('/sessions'), {
    headers: { Authorization: `Bearer ${session.accessToken}` },
  });
  if (access.status === 403) {
    throw new Error('Esta cuenta no pertenece al grupo de especialistas.');
  }
  if (!access.ok) {
    throw new Error(
      access.status === 401
        ? 'La cuenta no tiene acceso a la API NeuroFlex.'
        : 'No se pudo validar el acceso del especialista en AWS.',
    );
  }
  return session;
}

async function readStoredSession(): Promise<DashboardSession> {
  const stored = await AsyncStorage.getItem(DASHBOARD_SESSION_KEY);
  if (!stored) throw new Error('La sesión del dashboard expiró. Inicia sesión nuevamente.');
  try {
    const session = JSON.parse(stored) as Partial<DashboardSession>;
    if (
      typeof session.accessToken !== 'string' ||
      typeof session.expiresAt !== 'number' ||
      typeof session.email !== 'string'
    ) {
      throw new Error('La sesión guardada no es válida.');
    }
    return session as DashboardSession;
  } catch {
    await AsyncStorage.removeItem(DASHBOARD_SESSION_KEY);
    throw new Error('La sesión guardada no es válida. Inicia sesión nuevamente.');
  }
}

async function refreshSession(
  session: DashboardSession,
): Promise<DashboardSession> {
  if (!session.refreshToken) {
    await AsyncStorage.removeItem(DASHBOARD_SESSION_KEY);
    throw new Error('La sesión expiró. Inicia sesión nuevamente.');
  }
  const { clientId } = cognitoConfig();
  const response = await cognitoRequest('InitiateAuth', {
    AuthFlow: 'REFRESH_TOKEN_AUTH',
    ClientId: clientId,
    AuthParameters: { REFRESH_TOKEN: session.refreshToken },
  });
  const refreshed = toDashboardSession(
    session.email,
    response.AuthenticationResult ?? {},
    session.refreshToken,
  );
  await AsyncStorage.setItem(DASHBOARD_SESSION_KEY, JSON.stringify(refreshed));
  return refreshed;
}

export async function dashboardApiFetch(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  let session = await readStoredSession();
  if (session.expiresAt <= Date.now() + 60_000) {
    session = await refreshSession(session);
  }

  const send = (token: string) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return fetch(apiUrl(path), {
      ...init,
      headers,
    });
  };

  let response = await send(session.accessToken);
  if (response.status === 401 && session.refreshToken) {
    session = await refreshSession(session);
    response = await send(session.accessToken);
  }
  return response;
}

export async function confirmPreSession(
  code: string,
  participantId: string,
): Promise<void> {
  const response = await dashboardApiFetch('/pre-sessions/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.trim().toUpperCase(), participant_id: participantId.trim() }),
  });
  const payload = (await response.json()) as { error?: string };
  if (!response.ok) {
    throw new Error(payload.error ?? 'No se pudo confirmar el código de Unity.');
  }
}

export async function finalizeSessionFromDashboard(
  sessionId: string,
): Promise<void> {
  const response = await dashboardApiFetch('/sessions/close', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, reason: 'dashboard' }),
  });
  const payload = (await response.json()) as { error?: string };
  if (!response.ok) {
    throw new Error(payload.error ?? 'No se pudo finalizar la sesión.');
  }
}