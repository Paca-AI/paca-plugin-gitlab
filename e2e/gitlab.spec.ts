import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, test } from "@playwright/test";
import {
	API_URL,
	authRequest,
	BASE_URL,
	cleanupProjectsByPrefix,
	createProject,
	newRunId,
	signIn,
} from "../../tests/helpers/e2e-api";
import { createTask } from "../../tests/helpers/plugin";

const PLUGIN_ID = "com.paca.gitlab";
const PREFIX = "E2E_GITLAB_";
const RUN_ID = newRunId();
const TOKEN = "glpat-e2e-good-token";
const HOOKS_URL = "http://127.0.0.1:9448/";

interface Hook {
	project: string;
	url: string;
	token: string;
}

const gitUrl = (projectId: string, path: string) =>
	`${API_URL}/projects/${projectId}/git${path}`;

async function seed(request: APIRequestContext, name: string) {
	await authRequest(request);
	return createProject(request, `${PREFIX}${name}_${RUN_ID}`);
}

async function beginTokenSetup(
	request: APIRequestContext,
	projectId: string,
): Promise<string> {
	const response = await request.post(gitUrl(projectId, "/connections/setup"), {
		data: {
			provider_id: PLUGIN_ID,
			host: "gitlab.com",
			return_url: `${BASE_URL}/projects/${projectId}/settings`,
		},
	});
	expect(response.ok(), await response.text()).toBeTruthy();
	return (await response.json()).data.state;
}

const listHooks = async (request: APIRequestContext): Promise<Hook[]> =>
	(await request.get(HOOKS_URL)).json();

/**
 * Connects with the token and links acme/`repo`. Returns the repository and the
 * webhook Paca registered for it at the fake.
 */
async function connectAndLink(
	request: APIRequestContext,
	projectId: string,
	repo: string,
) {
	const known = new Set((await listHooks(request)).map((h) => h.url));
	const state = await beginTokenSetup(request, projectId);
	const completed = await request.post(
		gitUrl(projectId, "/connections/setup/complete"),
		{ data: { state, params: { token: TOKEN } } },
	);
	expect(completed.ok(), await completed.text()).toBeTruthy();
	const identityId = (await completed.json()).data.identity.id;
	const linked = await request.post(gitUrl(projectId, "/repositories"), {
		data: {
			provider_id: PLUGIN_ID,
			host: "gitlab.com",
			path_or_url: `acme/${repo}`,
			identity_id: identityId,
		},
	});
	expect(linked.ok(), await linked.text()).toBeTruthy();
	const hook = (await listHooks(request)).find(
		(h) => h.project === `acme/${repo}` && !known.has(h.url),
	);
	expect(hook, "no webhook was registered").toBeTruthy();
	return { repository: (await linked.json()).data, hook: hook as Hook };
}

/** Delivers a merge request event carrying `token`, as GitLab would. */
function deliver(
	request: APIRequestContext,
	hook: Hook,
	payload: object,
	token = hook.token,
) {
	// The registered URL carries the public address; reach it through the stack.
	const url = `${BASE_URL}${new URL(hook.url).pathname}`;
	return request.post(url, {
		data: payload,
		headers: {
			"X-Gitlab-Event": "Merge Request Hook",
			"X-Gitlab-Event-UUID": randomUUID(),
			"X-Gitlab-Token": token,
		},
	});
}

test.describe("GitLab plugin", () => {
	test.afterAll(async ({ request }) => {
		await cleanupProjectsByPrefix(request, PREFIX);
	});

	test("connects with a token and links a project in project settings", async ({
		page,
		request,
	}) => {
		// The first calls into a freshly loaded plugin can take several seconds.
		test.slow();
		const slow = { timeout: 30_000 };
		const projectId = await seed(request, "ui");
		await signIn(page);
		await page.goto(`${BASE_URL}/projects/${projectId}/settings#git`);

		await page.getByRole("button", { name: "Add GitLab" }).click();
		const dialog = page.getByRole("dialog");
		// The first step asks for the host, gitlab.com by default.
		await dialog.locator('button[type="submit"]').click();
		await dialog.locator('input[type="password"]').fill(TOKEN);
		await dialog.locator('button[type="submit"]').click();
		await expect(page.getByText("e2e-bot").first()).toBeVisible(slow);

		await page.getByRole("tab", { name: /Repositories/ }).click();
		await page
			.getByRole("button", { name: "Link a repository" })
			.first()
			.click();
		await dialog.getByLabel("Project", { exact: true }).fill("acme/web");
		await dialog.getByRole("button", { name: "Link", exact: true }).click();
		await expect(page.getByText("acme/web").first()).toBeVisible(slow);

		const listed = await (
			await request.get(gitUrl(projectId, "/repositories"))
		).json();
		expect(JSON.stringify(listed)).not.toContain(TOKEN);
	});

	test("rejects a token GitLab does not accept", async ({ request }) => {
		const projectId = await seed(request, "badtoken");
		const state = await beginTokenSetup(request, projectId);
		const completed = await request.post(
			gitUrl(projectId, "/connections/setup/complete"),
			{ data: { state, params: { token: "glpat-wrong" } } },
		);
		expect(completed.status()).toBe(400);
		expect(await completed.text()).toContain("rejected the token");
	});

	test("a merge request webhook links the request to the task it names", async ({
		page,
		request,
	}) => {
		const projectId = await seed(request, "webhook");
		const project = await (
			await request.get(`${API_URL}/projects/${projectId}`)
		).json();
		const task = await createTask(request, projectId, `${PREFIX}task`);
		const key = `${project.data.task_id_prefix}-${task.task_number}`;
		const { hook } = await connectAndLink(request, projectId, "api");

		const repository = {
			id: 101,
			path_with_namespace: "acme/api",
			default_branch: "main",
		};
		const payload = {
			object_kind: "merge_request",
			user: { id: 8, username: "octocat" },
			project: repository,
			object_attributes: {
				iid: 7,
				action: "open",
				state: "opened",
				title: `${key} Add the endpoint`,
				description: "",
				url: "https://gitlab.com/acme/api/-/merge_requests/7",
				author_id: 8,
				source_branch: "feature/endpoint",
				target_branch: "main",
				source_project_id: 101,
				target_project_id: 101,
				last_commit: { id: "a".repeat(40) },
				source: repository,
				target: repository,
			},
		};

		const forged = await deliver(request, hook, payload, "not-the-secret");
		expect(forged.status()).toBeGreaterThanOrEqual(400);

		const accepted = await deliver(request, hook, payload);
		expect(accepted.ok(), await accepted.text()).toBeTruthy();

		await signIn(page);
		await expect(async () => {
			await page.goto(`${BASE_URL}/projects/${projectId}/tasks/${task.id}`);
			await expect(page.getByText("Add the endpoint").first()).toBeVisible({
				timeout: 3_000,
			});
		}).toPass({ timeout: 30_000 });
	});

	test("unlinking a repository removes its webhook from GitLab", async ({
		request,
	}) => {
		const projectId = await seed(request, "unlink");
		const { repository, hook } = await connectAndLink(
			request,
			projectId,
			"web",
		);

		const removed = await request.delete(
			gitUrl(projectId, `/repositories/${repository.id}`),
		);
		expect(removed.ok(), await removed.text()).toBeTruthy();
		await expect
			.poll(async () => {
				const hooks = await listHooks(request);
				return hooks.some((h) => h.url === hook.url);
			})
			.toBe(false);
	});
});
