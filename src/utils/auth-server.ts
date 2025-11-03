import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { auth } from "@/utils/auth";

type AuthSession = Awaited<ReturnType<typeof auth.api.getSession>>;

async function getSessionFromHeaders(headers: Headers | HeadersInit) {
	return auth.api.getSession({ headers });
}

export const getSessionFn = createServerFn({ method: "GET" }).handler(
	async () => {
		const headers = getRequestHeaders();
		return getSessionFromHeaders(headers);
	},
);

export async function getSession(request?: Request) {
	if (request) {
		return getSessionFromHeaders(request.headers);
	}

	return getSessionFn();
}

export async function requireUserSession(request?: Request) {
	const session = await getSession(request);

	if (!session?.user) {
		throw new Response(
			JSON.stringify({
				error: "Unauthorized",
			}),
			{
				status: 401,
				headers: {
					"content-type": "application/json",
				},
			},
		);
	}

	return session as AuthSession & { user: NonNullable<AuthSession["user"]> };
}
