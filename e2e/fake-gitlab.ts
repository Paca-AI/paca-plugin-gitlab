// The parts of the GitLab REST API that connecting with a token and linking a
// project need, on :443. The one accepted token is GOOD_TOKEN. Registered
// project webhooks are listed on :8080.
declare const Bun: {
	serve(options: object): unknown;
	file(path: string): unknown;
};

const GOOD_TOKEN = "glpat-e2e-good-token";

interface Hook {
	id: number;
	project: string;
	url: string;
	token: string;
}

let hooks: Hook[] = [];
let nextHook = 1;

const project = (name: string, id: number) => ({
	id,
	path_with_namespace: `acme/${name}`,
	default_branch: "main",
	visibility: "private",
	description: `The ${name} project`,
	permissions: { project_access: { access_level: 40 }, group_access: null },
});
const projects = [project("api", 101), project("web", 102)];

const notFound = () =>
	Response.json({ message: "404 Not Found" }, { status: 404 });

Bun.serve({
	port: 443,
	tls: {
		cert: Bun.file("/certs/server.crt"),
		key: Bun.file("/certs/server.key"),
	},
	async fetch(request: Request) {
		const { pathname } = new URL(request.url);
		console.log(request.method, pathname);
		const credential =
			request.headers.get("private-token") ??
			request.headers.get("authorization");
		if (!credential?.endsWith(GOOD_TOKEN)) {
			return Response.json({ message: "401 Unauthorized" }, { status: 401 });
		}
		if (pathname === "/api/v4/user") {
			return Response.json({ id: 7, username: "e2e-bot", name: "E2E Bot" });
		}
		if (pathname === "/api/v4/personal_access_tokens/self") {
			return Response.json({
				user_id: 7,
				scopes: ["api"],
				expires_at: null,
				active: true,
			});
		}
		if (pathname === "/api/v4/projects") return Response.json(projects);

		// A project is addressed by its id or its URL-encoded path.
		const match = /^\/api\/v4\/projects\/([^/]+)(\/hooks(?:\/(\d+))?)?$/.exec(
			pathname,
		);
		const ref = decodeURIComponent(match?.[1] ?? "");
		const found = projects.find(
			(p) => String(p.id) === ref || p.path_with_namespace === ref,
		);
		if (!match || !found) return notFound();
		const [, , hooksPath, hookId] = match;
		if (!hooksPath) return Response.json(found);
		const path = found.path_with_namespace;
		if (request.method === "GET") {
			return Response.json(hooks.filter((h) => h.project === path));
		}
		if (request.method === "DELETE") {
			hooks = hooks.filter((h) => h.id !== Number(hookId));
			return new Response(null, { status: 204 });
		}
		const body = await request.json();
		const hook = {
			id: hookId ? Number(hookId) : nextHook++,
			project: path,
			url: body.url,
			token: body.token,
		};
		hooks = [...hooks.filter((h) => h.id !== hook.id), hook];
		return Response.json(hook, { status: 201 });
	},
});

Bun.serve({
	port: 8080,
	fetch: () => Response.json(hooks),
});
