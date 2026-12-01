import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { deleteAnnualBudget, fetchAnnualBudgets, fetchEntries, saveAnnualBudget } from "./finance-api";

function browserConfig(values: Record<string, string>) {
  const env = { ...process.env };
  delete env.NEXT_PUBLIC_SUPABASE_URL;
  delete env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  Object.assign(env, values);
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    globalThis.fetch = async (url, options) => {
      console.log(JSON.stringify({ url: String(url), key: new Headers(options.headers).get("apikey") }));
      return new Response("[]", { headers: { "Content-Type": "application/json" } });
    };
    const { createBrowserClient } = await import("./src/lib/finance-api.ts");
    const client = createBrowserClient();
    if (client) await client.from("entries").select("id");
    else console.log(JSON.stringify({ configured: false }));
  `], { env, encoding: "utf8" });
  return JSON.parse(output.trim());
}

test("browser connects with only a publishable key and prefers it over the legacy key", () => {
  const values = {
    NEXT_PUBLIC_SUPABASE_URL: " https://ledger.example.test ",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: " sb_publishable_fixture ",
  };
  const expected = { url: "https://ledger.example.test/rest/v1/entries?select=id", key: "sb_publishable_fixture" };
  assert.deepEqual(browserConfig(values), expected);
  assert.deepEqual(browserConfig({ ...values, NEXT_PUBLIC_SUPABASE_ANON_KEY: "legacy-fixture" }), expected);
});

test("browser retains legacy anon configuration and treats a blank publishable key as absent", () => {
  const values = {
    NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "legacy-fixture",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "  ",
  };
  assert.deepEqual(browserConfig(values), {
    url: "http://127.0.0.1:54321/rest/v1/entries?select=id", key: "legacy-fixture",
  });
});

test("browser shows setup when its URL or public key is missing", () => {
  assert.deepEqual(browserConfig({ NEXT_PUBLIC_SUPABASE_URL: "https://ledger.example.test" }), { configured: false });
  assert.deepEqual(browserConfig({ NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_fixture" }), { configured: false });
});

test("fetchEntries decodes refunds and rejects amounts outside the joined category contract", async () => {
  const row = {
    id: "00000000-0000-4000-8000-000000000010",
    occurred_on: "2026-10-06",
    amount_cents: -1230,
    description: "Refund",
    category: {
      id: "00000000-0000-4000-8000-000000000002",
      label: "Groceries", kind: "expense", color: "#abc123",
      sort_order: 2, archived: false,
    },
  };
  let responseRow = row;
  const client = createClient("https://ledger.example.test", "anon-fixture", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async () => new Response(JSON.stringify([responseRow]), {
        headers: { "Content-Type": "application/json" },
      }),
    },
  });
  const read = () => fetchEntries(client, "fixture-user", null, null, new AbortController().signal);
  assert.deepEqual(await read(), [{
    id: row.id, date: row.occurred_on, amountCents: -1230, description: "Refund",
    category: {
      id: row.category.id, label: "Groceries", kind: "expense",
      color: "#abc123", sortOrder: 2, archived: false,
    },
  }]);
  for (const kind of ["income", "investment"]) {
    responseRow = { ...row, category: { ...row.category, kind } };
    await assert.rejects(read(), /must be positive/);
  }
  for (const amount_cents of [0, 1.5, 100_000_000_000, -100_000_000_000]) {
    responseRow = { ...row, amount_cents };
    await assert.rejects(read(), /nonzero and at most/);
  }
});

const budgetOwner = "00000000-0000-4000-8000-000000000001";
const budgetId = "00000000-0000-4000-8000-000000000002";
const expenseCategory = "00000000-0000-4000-8000-000000000003";
const budgetRow = {
  id: budgetId, label: "Travel", budget_year: 2026, limit_cents: 10_000,
  category_ids: [expenseCategory], net_spent_cents: "-9007199254740993", has_entries: true,
};

test("fetchAnnualBudgets orders and paginates the year's exact signed totals", async () => {
  const signal = new AbortController().signal;
  const requests: number[] = [];
  const client = createClient("https://ledger.example.test", "anon-fixture", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        assert.equal(url.pathname, "/rest/v1/rpc/list_annual_budgets");
        assert.equal(url.searchParams.get("order"), "label.asc,id.asc");
        assert.equal(url.searchParams.get("limit"), "500");
        assert.deepEqual(JSON.parse(String(init?.body)), { p_user_id: budgetOwner, p_year: 2026 });
        assert.equal(init?.signal, signal);
        const offset = Number(url.searchParams.get("offset"));
        requests.push(offset);
        return Response.json(offset === 0
          ? Array.from({ length: 500 }, (_, index) => ({
            ...budgetRow, id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`,
          }))
          : [budgetRow]);
      },
    },
  });
  const budgets = await fetchAnnualBudgets(client, budgetOwner, 2026, signal);
  assert.deepEqual(requests, [0, 500]);
  assert.equal(budgets.length, 501);
  assert.deepEqual(budgets.at(-1), {
    id: budgetId, label: "Travel", year: 2026, limitCents: 10_000,
    categoryIds: [expenseCategory], netSpentCents: BigInt("-9007199254740993"), hasEntries: true,
  });
});

test("fetchAnnualBudgets rejects malformed payloads and rows from another year", async () => {
  let payload: unknown;
  const client = createClient("https://ledger.example.test", "anon-fixture", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async () => Response.json(payload) },
  });
  const read = () => fetchAnnualBudgets(client, budgetOwner, 2026, new AbortController().signal);
  for (const malformed of [
    null, {},
    [{ ...budgetRow, net_spent_cents: 12 }],
    [{ ...budgetRow, net_spent_cents: "1.23" }],
    [{ ...budgetRow, has_entries: "true" }],
    [{ ...budgetRow, limit_cents: 0 }],
    [{ ...budgetRow, category_ids: [null] }],
  ]) {
    payload = malformed;
    await assert.rejects(read(), /could not be read/);
  }
  payload = [{ ...budgetRow, budget_year: 2027 }];
  await assert.rejects(read(), /do not match this year/);
});

test("budget writes check the session and map database save errors", async () => {
  let responseError = { code: "", message: "" };
  let writeCount = 0;
  const client = createClient("https://ledger.example.test", "anon-fixture", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/auth/v1/token") return Response.json({
          access_token: "token-fixture", refresh_token: "refresh-fixture",
          expires_in: 3600, token_type: "bearer", user: { id: budgetOwner },
        });
        writeCount++;
        assert.equal(url.pathname, "/rest/v1/rpc/save_annual_budget");
        assert.equal(init?.method, "POST");
        assert.deepEqual(JSON.parse(String(init?.body)), {
          p_user_id: budgetOwner, p_action: "create", p_id: budgetId, p_year: 2026,
          p_label: "Travel", p_limit_cents: 10_000, p_category_ids: [expenseCategory],
        });
        return Response.json(responseError, { status: 400 });
      },
    },
  });
  const input = { id: budgetId, year: 2026, label: " Travel ", limitCents: 10_000, categoryIds: [expenseCategory] };
  const save = () => saveAnnualBudget(client, budgetOwner, "create", input);
  await assert.rejects(save(), /session changed/);
  await assert.rejects(deleteAnnualBudget(client, budgetOwner, budgetId), /session changed/);
  assert.equal(writeCount, 0);
  assert.equal((await client.auth.signInWithPassword({ email: "fixture@example.test", password: "fixture" })).error, null);
  for (const [code, message, expected] of [
    ["23505", 'duplicate key value violates unique constraint "budgets_owner_year_label_unique"', /name already exists for this year/],
    ["23505", "A budget with that name already exists for this year.", /name already exists for this year/],
    ["23505", "Duplicate budget ID", /ID already exists with different details/],
    ["23514", "Invalid category", /active expense category from your account/],
    ["42501", "Your session changed in the database.", /session changed in the database/],
  ] as const) {
    responseError = { code, message };
    await assert.rejects(save(), expected);
  }
  assert.equal(writeCount, 5);
});
