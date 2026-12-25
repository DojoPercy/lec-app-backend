import { importPKCS8, SignJWT } from "jose";

// Google Play Developer API (androidpublisher v3) for one-time in-app
// products: verify a purchase, consume it, and list refunds.
// https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products
//
// Auth is a Google Cloud service account linked in Play Console (Users and
// permissions → invite the service account email, with "View financial data"
// and "Manage orders and subscriptions").

export type GooglePlayEnv = {
  /** The service account's JSON key file contents. */
  GOOGLE_PLAY_SERVICE_ACCOUNT?: string;
  /** Android applicationId. Defaults to com.wtgf.app. */
  GOOGLE_PLAY_PACKAGE_NAME?: string;
  /** Overrides for tests. */
  GOOGLE_PLAY_API_URL?: string;
  GOOGLE_OAUTH_TOKEN_URL?: string;
};

export type GooglePlayConfig = {
  packageName: string;
  clientEmail: string;
  privateKey: string;
  privateKeyId?: string;
  apiUrl: string;
  tokenUrl: string;
};

const SCOPE = "https://www.googleapis.com/auth/androidpublisher";

export function googlePlayConfig(env: GooglePlayEnv): GooglePlayConfig | null {
  if (!env.GOOGLE_PLAY_SERVICE_ACCOUNT) return null;
  let key: { client_email?: string; private_key?: string; private_key_id?: string };
  try {
    key = JSON.parse(env.GOOGLE_PLAY_SERVICE_ACCOUNT);
  } catch {
    console.error("[google-play] GOOGLE_PLAY_SERVICE_ACCOUNT is not valid JSON");
    return null;
  }
  if (!key.client_email || !key.private_key) {
    console.error("[google-play] service account JSON lacks client_email / private_key");
    return null;
  }
  return {
    packageName: env.GOOGLE_PLAY_PACKAGE_NAME?.trim() || "com.wtgf.app",
    clientEmail: key.client_email,
    privateKey: key.private_key,
    privateKeyId: key.private_key_id,
    apiUrl: env.GOOGLE_PLAY_API_URL || "https://androidpublisher.googleapis.com/androidpublisher/v3",
    tokenUrl: env.GOOGLE_OAUTH_TOKEN_URL || "https://oauth2.googleapis.com/token",
  };
}

/**
 * Default Play product for an exam's price: exam_ghs_3000 for GH₵30.00.
 * One product per price point, so new exams at an existing price need no
 * Play Console work. `exams.googlePlayProductId` overrides it.
 */
export function defaultProductId(price: number, currency: string): string {
  return `exam_${currency.toLowerCase()}_${price}`;
}

/** Product IDs Play accepts: lowercase letters, digits, underscores, periods; starts with a letter or digit. */
export const PRODUCT_ID_RE = /^[a-z0-9][a-z0-9._]{0,98}$/;

export class GooglePlayError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "GooglePlayError";
  }
}

// Access tokens last an hour; reuse one per isolate until shortly before expiry.
let cachedToken: { key: string; token: string; expiresAt: number } | null = null;

async function accessToken(config: GooglePlayConfig): Promise<string> {
  const cacheKey = `${config.clientEmail}:${config.privateKeyId ?? ""}:${config.tokenUrl}`;
  if (cachedToken && cachedToken.key === cacheKey && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.token;
  }

  const key = await importPKCS8(config.privateKey, "RS256");
  const assertion = await new SignJWT({ scope: SCOPE })
    .setProtectedHeader({ alg: "RS256", typ: "JWT", ...(config.privateKeyId ? { kid: config.privateKeyId } : {}) })
    .setIssuer(config.clientEmail)
    .setAudience(config.tokenUrl)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key);

  const res = await fetch(config.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !data.access_token) {
    throw new GooglePlayError(res.status, `Google OAuth failed: ${data.error ?? ""} ${data.error_description ?? ""}`.trim());
  }
  cachedToken = { key: cacheKey, token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 };
  return data.access_token;
}

async function call<T>(config: GooglePlayConfig, method: "GET" | "POST", path: string): Promise<T> {
  const res = await fetch(`${config.apiUrl}/applications/${encodeURIComponent(config.packageName)}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await accessToken(config)}` },
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T & { error?: { message?: string } }) : ({} as T & { error?: { message?: string } });
  if (!res.ok) {
    throw new GooglePlayError(res.status, `Google Play ${res.status}: ${data.error?.message ?? text.slice(0, 200)}`);
  }
  return data;
}

/** purchases.products resource. Fields Google documents as int64 arrive as strings. */
export type ProductPurchase = {
  /** 0 purchased, 1 canceled, 2 pending. */
  purchaseState?: number;
  /** 0 not yet consumed, 1 consumed. */
  consumptionState?: number;
  /** 0 not yet acknowledged, 1 acknowledged. */
  acknowledgementState?: number;
  /** Only present for non-regular purchases: 0 test (license tester), 1 promo, 2 rewarded. */
  purchaseType?: number;
  orderId?: string;
  purchaseTimeMillis?: string;
  obfuscatedExternalAccountId?: string;
  obfuscatedExternalProfileId?: string;
  regionCode?: string;
  quantity?: number;
};

export function getProductPurchase(config: GooglePlayConfig, productId: string, purchaseToken: string) {
  return call<ProductPurchase>(
    config,
    "GET",
    `/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`
  );
}

/** Consume (which also acknowledges) so the product can be bought again. */
export async function consumeProductPurchase(config: GooglePlayConfig, productId: string, purchaseToken: string) {
  await call<Record<string, never>>(
    config,
    "POST",
    `/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:consume`
  );
}

export type VoidedPurchase = {
  purchaseToken: string;
  orderId?: string;
  voidedTimeMillis?: string;
  /** 0 user, 1 developer, 2 Google. */
  voidedSource?: number;
  /** 0 other, 1 remorse, 2 not received, 3 defective, 4 accidental, 5 fraud, 6 friendly fraud, 7 chargeback. */
  voidedReason?: number;
};

/** Refunded / charged-back / canceled one-time purchases voided since `startTimeMs`. */
export async function listVoidedPurchases(config: GooglePlayConfig, startTimeMs: number): Promise<VoidedPurchase[]> {
  const all: VoidedPurchase[] = [];
  let pageToken: string | undefined;
  do {
    const query = new URLSearchParams({ startTime: String(startTimeMs), type: "0", maxResults: "1000" });
    if (pageToken) query.set("token", pageToken);
    const page = await call<{ voidedPurchases?: VoidedPurchase[]; tokenPagination?: { nextPageToken?: string } }>(
      config,
      "GET",
      `/purchases/voidedpurchases?${query}`
    );
    all.push(...(page.voidedPurchases ?? []));
    pageToken = page.tokenPagination?.nextPageToken;
  } while (pageToken);
  return all;
}

/** Forget the cached access token (tests). */
export function resetGooglePlayTokenCache(): void {
  cachedToken = null;
}
