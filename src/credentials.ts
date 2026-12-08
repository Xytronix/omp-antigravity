/** Parsing of the structured API key (`antigravityApiKey`) the host threads into every request. */
import * as AIError from "@oh-my-pi/pi-ai/error";
import { type } from "@oh-my-pi/omptype";

const optionalString = type("unknown").pipe(raw => {
	const out = type("string")(raw);
	return out instanceof type.errors ? undefined : out;
});

const innerCredentialsSchema = type({
	"token?": optionalString,
	"projectId?": optionalString,
	"project_id?": optionalString,
	"userTier?": optionalString,
	"refreshToken?": optionalString,
	"refresh?": optionalString,
	"email?": optionalString,
	"accountId?": optionalString,
	"expiresAt?": "unknown",
	"expires?": "unknown",
});

const credentialsSchema = type("unknown").pipe(raw => {
	const out = innerCredentialsSchema(raw);
	return out instanceof type.errors ? {} : out;
});

export interface ParsedCredentials {
	accessToken: string;
	projectId: string;
	/** Provider-reported tier id (`loadCodeAssist` `currentTier.id`). */
	userTier?: string;
	refreshToken?: string;
	expiresAt?: number;
	email?: string;
	accountId?: string;
}

function normalizeExpiryMs(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	return value < 10_000_000_000 ? value * 1000 : value;
}

function nonEmpty(value: string | undefined): string | undefined {
	return value && value.length > 0 ? value : undefined;
}

export function parseAntigravityCredentials(apiKeyRaw: string): ParsedCredentials {
	let rawCredentials: unknown;
	try {
		rawCredentials = JSON.parse(apiKeyRaw);
	} catch {
		throw new AIError.ValidationError("Invalid Google Cloud Code Assist credentials. Use /login to re-authenticate.");
	}
	const parsed = credentialsSchema(rawCredentials);
	if (parsed instanceof type.errors) {
		throw new AIError.ValidationError("Invalid Google Cloud Code Assist credentials. Use /login to re-authenticate.");
	}
	const projectId = parsed.projectId ?? parsed.project_id;
	if (parsed.token === undefined || projectId === undefined) {
		throw new AIError.ValidationError(
			"Missing token or projectId in Google Cloud credentials. Use /login to re-authenticate.",
		);
	}
	return {
		accessToken: parsed.token,
		projectId,
		userTier: nonEmpty(parsed.userTier),
		refreshToken: parsed.refreshToken ?? parsed.refresh,
		expiresAt: normalizeExpiryMs(parsed.expiresAt ?? parsed.expires),
		email: nonEmpty(parsed.email),
		accountId: nonEmpty(parsed.accountId),
	};
}

/**
 * Per-account identity key (the host's `oauthAccountKey` precedence: account
 * id, else email, else project id). Selects the serving account's envelope
 * identity and discovered wire profiles.
 */
export function antigravityAccountKey(credentials: Pick<ParsedCredentials, "accountId" | "email" | "projectId">): string {
	return credentials.accountId ?? credentials.email ?? credentials.projectId;
}
