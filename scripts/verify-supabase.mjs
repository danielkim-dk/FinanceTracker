import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import {
  createCategory, deleteAnnualBudget, fetchAnnualBudgets, fetchCategories, fetchEntries, fetchMonthlyNote,
  insertEntries, renameCategory, saveAnnualBudget, saveMonthlyNote, setCategoryArchived, updateEntry,
} from "../src/lib/finance-api.ts";

const status = JSON.parse(execFileSync(resolve("node_modules/.bin/supabase"), ["status", "-o", "json"], { encoding: "utf8" }));
assert.equal(new URL(status.API_URL).hostname, "127.0.0.1", "Only the disposable local stack may be tested.");
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(status.API_URL, status.SERVICE_ROLE_KEY, options);
const anonymous = createClient(status.API_URL, status.ANON_KEY, options);
const users = [];

async function account() {
  const client = createClient(status.API_URL, status.ANON_KEY, options);
  const { data, error } = await client.auth.signUp({
    email: `verify-${randomUUID()}@example.test`,
    password: `Local-${randomUUID()}!`,
  });
  assert.equal(error, null, "Local email/password signup succeeds.");
  assert.ok(data.session, "Local signup returns a session without an email provider.");
  users.push(data.user.id);
  return { client, id: data.user.id };
}

async function verifyAnnualBudgets(a, b, switchedRequest, { travel, groceries, shopping, transport, income }) {
  const read = (account, year) => fetchAnnualBudgets(account.client, account.id, year, new AbortController().signal);
  const save = (account, budget, action = "create") => saveAnnualBudget(account.client, account.id, action, budget);
  const budget = { id: randomUUID(), year: 2026, label: "Travel", limitCents: 10_000, categoryIds: [travel, groceries] };
  const byId = async (input) => (await read(a, input.year)).find((item) => item.id === input.id);
  const expense = (category_id, occurred_on, amount_cents) => ({
    id: randomUUID(), category_id, occurred_on, amount_cents, description: "Annual budget fixture",
  });
  const december = expense(travel, "2026-12-31", 3500);
  const fixtures = [
    expense(travel, "1900-01-01", 33), expense(travel, "2100-12-31", 44),
    expense(travel, "2025-12-31", 10_000), expense(travel, "2026-01-01", 2000),
    december, expense(travel, "2027-01-01", 30_000), expense(groceries, "2026-05-01", -500),
    expense(shopping, "2026-05-02", 500), expense(shopping, "2026-05-03", -500),
  ];
  assert.equal((await a.client.from("entries").insert(fixtures)).error, null);

  await Promise.all([save(a, budget), save(a, budget)]);
  await save(a, { ...budget, categoryIds: [...budget.categoryIds].reverse() });
  assert.deepEqual(await read(a, 2026), [{
    ...budget, categoryIds: [...budget.categoryIds].sort(), netSpentCents: 5000n, hasEntries: true,
  }], "Identical concurrent and reordered retries save one budget with both categories and the full calendar-year net.");
  await assert.rejects(save(a, { ...budget, limitCents: 11_000 }), /different details/);
  await assert.rejects(save(a, { ...budget, categoryIds: [travel] }), /different details/);
  await assert.rejects(save(a, { ...budget, year: 2027 }), /different details/);
  await assert.rejects(save(a, { ...budget, id: randomUUID(), label: "travel" }), /name already exists for this year/);

  const nextYear = { ...budget, id: randomUUID(), year: 2027 };
  await save(a, nextYear);
  assert.equal((await byId(nextYear)).netSpentCents, 30_000n);
  for (const [year, net] of [[1900, 33n], [2100, 44n]]) {
    const boundary = { ...budget, id: randomUUID(), year };
    await save(a, boundary);
    assert.equal((await byId(boundary)).netSpentCents, net, `The year ${year} includes its boundary entry.`);
  }
  for (const year of [1899, 2101]) {
    await assert.rejects(read(a, year));
    assert.equal((await a.client.rpc("list_annual_budgets", { p_user_id: a.id, p_year: year })).error?.code, "22023");
  }
  for (const [label, categoryIds, net, hasEntries] of [
    ["Overlap", [travel], 5500n, true], ["Refund only", [groceries], -500n, true],
    ["Zero net", [shopping], 0n, true], ["Empty", [transport], 0n, false], ["Unlinked", [], 0n, false],
  ]) {
    const variant = { ...budget, id: randomUUID(), label, categoryIds };
    await save(a, variant);
    assert.deepEqual(await byId(variant), { ...variant, netSpentCents: net, hasEntries });
  }
  assert.equal((await a.client.from("entries").update({ occurred_on: "2027-01-02" }).eq("id", december.id)).error, null);
  assert.equal((await byId(budget)).netSpentCents, 1500n);
  assert.equal((await byId(nextYear)).netSpentCents, 33_500n, "Moving an entry changes both affected years.");

  await setCategoryArchived(a.client, a.id, travel, true);
  await save(a, budget);
  const original = await byId(budget);
  for (const category of [travel, income]) {
    const invalid = { ...budget, id: randomUUID(), label: "Invalid new link", categoryIds: [transport, category] };
    await assert.rejects(save(a, invalid), /active expense category/);
    assert.equal(await byId(invalid), undefined, "Rejected links roll back the new budget.");
  }
  await assert.rejects(save(a, { ...budget, label: "Rolled back", limitCents: 20_000, categoryIds: [income] }, "edit"), /active expense category/);
  assert.deepEqual(await byId(budget), original, "A rejected edit restores the previous details and links.");
  await assert.rejects(save(a, { ...budget, label: "OVERLAP" }, "edit"), /name already exists for this year/);
  await save(a, { ...budget, label: "Updated travel", limitCents: 20_000, categoryIds: [travel, groceries, transport] }, "edit");
  assert.deepEqual(await byId(budget), {
    ...original, label: "Updated travel", limitCents: 20_000, categoryIds: [travel, groceries, transport].sort(),
  }, "Editing keeps the archived category and its totals while adding an active category.");
  await save(a, { ...budget, categoryIds: [groceries] }, "edit");
  assert.deepEqual((await byId(budget)).categoryIds, [groceries]);
  assert.equal((await byId(budget)).netSpentCents, -500n);
  await assert.rejects(save(a, budget, "edit"), /active expense category/);

  const bCategories = await fetchCategories(b.client, b.id, new AbortController().signal);
  const bTransport = bCategories.find((category) => category.label === "Transport").id;
  const bBudget = { ...budget, id: randomUUID(), categoryIds: [bTransport] };
  assert.equal((await b.client.from("entries").insert(expense(bTransport, "2026-12-31", 800))).error, null);
  await save(b, bBudget);
  assert.deepEqual(await read(b, 2026), [{ ...bBudget, netSpentCents: 800n, hasEntries: true }], "Budget names and totals are independent across accounts.");
  await assert.rejects(save(b, { ...bBudget, id: budget.id, label: "Foreign ID" }), /different details/);
  await assert.rejects(save(b, { ...bBudget, id: randomUUID(), label: "Foreign category", categoryIds: [groceries] }), /active expense category/);
  await assert.rejects(saveAnnualBudget(b.client, a.id, "edit", budget), /session changed/);
  await assert.rejects(deleteAnnualBudget(b.client, a.id, budget.id), /session changed/);
  await assert.rejects(fetchAnnualBudgets(b.client, a.id, 2026, new AbortController().signal), /session changed/);

  for (const request of [
    b.client.from("budgets").select("id").eq("id", budget.id),
    b.client.from("budgets").update({ label: "Hijacked" }).eq("id", budget.id).select("id"),
    b.client.from("budgets").delete().eq("id", budget.id).select("id"),
    b.client.from("budget_categories").select("budget_id").eq("budget_id", budget.id),
    b.client.from("budget_categories").delete().eq("budget_id", budget.id).select("budget_id"),
  ]) {
    const { data, error } = await request;
    assert.equal(error, null);
    assert.deepEqual(data, [], "Another account cannot see or change budgets or links.");
  }
  assert.equal((await b.client.from("budget_categories").insert({ budget_id: budget.id, category_id: bTransport })).error?.code, "23503");
  for (const change of [{ budget_year: 2027 }, { user_id: b.id }]) {
    assert.equal((await a.client.from("budgets").update(change).eq("id", budget.id)).error?.code, "42501", "Direct updates cannot move budgets across years or accounts.");
  }
  const rawBudget = {
    p_user_id: a.id, p_action: "create", p_id: randomUUID(), p_year: 2026,
    p_label: "Switched account fixture", p_limit_cents: 10_000, p_category_ids: [],
  };
  assert.equal((await anonymous.rpc("save_annual_budget", rawBudget)).error?.code, "42501");
  assert.equal((await anonymous.rpc("list_annual_budgets", { p_user_id: a.id, p_year: 2026 })).error?.code, "42501");
  for (const table of ["budgets", "budget_categories"])
    assert.equal((await anonymous.from(table).select("*")).error?.code, "42501");
  await assert.rejects(saveAnnualBudget(switchedRequest, a.id, "create", {
    id: rawBudget.p_id, year: 2026, label: rawBudget.p_label, limitCents: 10_000, categoryIds: [],
  }), /session changed/);
  await assert.rejects(fetchAnnualBudgets(switchedRequest, a.id, 2026, new AbortController().signal), /session changed/);
  assert.equal((await read(b, 2026)).length, 1, "A switched request cannot create a budget in the other account.");

  await deleteAnnualBudget(a.client, a.id, budget.id);
  await deleteAnnualBudget(a.client, a.id, budget.id);
  assert.equal(await byId(budget), undefined);
  assert.deepEqual((await a.client.from("budget_categories").select("budget_id").eq("budget_id", budget.id)).data, []);
  assert.equal((await a.client.from("entries").select("id").in("id", fixtures.map(({ id }) => id))).data.length, fixtures.length);
  assert.equal((await a.client.from("categories").select("id").eq("id", travel).single()).data.id, travel);
  assert.equal((await admin.auth.admin.deleteUser(b.id)).error, null, "Account deletion succeeds with linked budgets present.");
  users.splice(users.indexOf(b.id), 1);
  assert.deepEqual((await admin.from("budgets").select("id").eq("user_id", b.id)).data, []);
  assert.deepEqual((await admin.from("budget_categories").select("budget_id").eq("user_id", b.id)).data, []);
  console.log("PASS. Annual budgets, exact calendar totals and refunds, concurrent retries, atomic edits, removed category retention, tenant isolation, and delete cascades.");
}

try {
  const a = await account();
  const b = await account();
  const readNote = (client, uid, month) => fetchMonthlyNote(client, uid, month, new AbortController().signal);
  assert.deepEqual(await readNote(a.client, a.id, "2026-10"), { month: "2026-10", text: "" }, "A month without notes starts empty.");
  const note = { month: "2026-10", text: "  October plans\nSave for travel.\n용돈 <b>plain text</b>  " };
  await saveMonthlyNote(a.client, a.id, note);
  await saveMonthlyNote(a.client, a.id, note);
  assert.deepEqual(await readNote(a.client, a.id, "2026-10"), note, "Note save and retry preserve plain text, whitespace, and newlines.");
  assert.equal((await a.client.from("monthly_notes").select("month")).data.length, 1, "Retries cannot duplicate monthly notes.");
  const editedNote = { month: "2026-10", text: "Updated plans\n" + "Text without an arbitrary cap. ".repeat(100) };
  await saveMonthlyNote(a.client, a.id, editedNote);
  await saveMonthlyNote(a.client, a.id, { month: "2026-11", text: "November plans" });
  await saveMonthlyNote(b.client, b.id, { month: "2026-10", text: "Private second account" });
  assert.deepEqual(await readNote(a.client, a.id, "2026-10"), editedNote, "An edit persists without changing another month.");
  assert.deepEqual(await readNote(a.client, a.id, "2026-11"), { month: "2026-11", text: "November plans" });
  assert.deepEqual(await readNote(b.client, b.id, "2026-10"), { month: "2026-10", text: "Private second account" }, "The same month is independent per account.");
  assert.deepEqual(await readNote(b.client, a.id, "2026-10"), { month: "2026-10", text: "" }, "Another account cannot read notes through the gateway.");
  assert.deepEqual(await readNote(admin, b.id, "2026-10"), { month: "2026-10", text: "Private second account" }, "The gateway filters ownership even for a client that bypasses RLS.");
  const foreignNotesUpdate = await b.client.from("monthly_notes").update({ text: "Hijacked" }).eq("user_id", a.id).eq("month", "2026-10-01").select();
  assert.equal(foreignNotesUpdate.error, null);
  assert.deepEqual(foreignNotesUpdate.data, [], "Another account cannot update notes.");
  assert.ok((await b.client.from("monthly_notes").upsert({ user_id: a.id, month: "2026-12-01", text: "Forged owner" }, { onConflict: "user_id,month" })).error, "A forged note owner is rejected.");
  assert.ok((await a.client.from("monthly_notes").update({ user_id: b.id }).eq("month", "2026-11-01")).error, "Notes cannot be reassigned to another account.");
  assert.ok((await anonymous.from("monthly_notes").select("*")).error, "Anonymous note reads are rejected.");
  assert.ok((await anonymous.from("monthly_notes").insert({ user_id: a.id, month: "2026-12-01", text: "Anonymous" })).error, "Anonymous note writes are rejected.");
  assert.ok((await a.client.from("monthly_notes").delete().eq("month", "2026-10-01")).error, "Notes are cleared by saving empty text instead of deleting rows.");
  for (const invalidMonth of ["2026-00", "2026-13", "2026-10-01", "1899-12", "2101-01"]) {
    await assert.rejects(readNote(a.client, a.id, invalidMonth));
    await assert.rejects(saveMonthlyNote(a.client, a.id, { month: invalidMonth, text: "Invalid" }));
  }
  for (const invalidMonth of ["2026-10-02", "1899-12-01", "2101-01-01"]) {
    assert.ok((await a.client.from("monthly_notes").insert({ user_id: a.id, month: invalidMonth, text: "Invalid" })).error, "The database rejects non-month dates and out-of-range notes.");
  }
  await assert.rejects(saveMonthlyNote(b.client, a.id, note), /session changed/);
  await saveMonthlyNote(a.client, a.id, { month: "2026-10", text: "" });
  assert.deepEqual(await readNote(a.client, a.id, "2026-10"), { month: "2026-10", text: "" }, "Owners can clear saved notes.");
  assert.deepEqual(await readNote(a.client, a.id, "2026-11"), { month: "2026-11", text: "November plans" }, "Clearing notes preserves other months.");
  const { data: categories, error: categoryError } = await a.client.from("categories").select("*").order("sort_order");
  assert.equal(categoryError, null);
  const salary = categories.find((category) => category.label === "Salary");
  const row = { id: randomUUID(), occurred_on: "2026-10-06", category_id: salary.id, amount_cents: 10025, description: "Isolation fixture" };
  const insert = await a.client.from("entries").insert(row).select().single();
  assert.equal(insert.error, null);
  assert.equal(insert.data.user_id, a.id, "Ownership comes from the authenticated database default.");
  assert.equal(insert.data.amount_cents, 10025);

  const own = await a.client.from("entries").select("*, category:categories(*)").eq("id", row.id).single();
  assert.equal(own.data.category.label, "Salary");
  const foreign = await b.client.from("entries").select("*").eq("id", row.id);
  assert.deepEqual(foreign.data, [], "Another user cannot read the entry.");
  const foreignUpdate = await b.client.from("entries").update({ amount_cents: 1 }).eq("id", row.id).select();
  assert.deepEqual(foreignUpdate.data, [], "Another user cannot update the entry.");
  const foreignDelete = await b.client.from("entries").delete().eq("id", row.id).select();
  assert.deepEqual(foreignDelete.data, [], "Another user cannot delete the entry.");
  const foreignInsert = await b.client.from("entries").insert({ ...row, id: randomUUID(), user_id: a.id });
  assert.ok(foreignInsert.error, "A forged owner is rejected.");
  const reassignment = await a.client.from("entries").update({ user_id: b.id }).eq("id", row.id);
  assert.ok(reassignment.error, "An owner cannot reassign the row to another user.");
  const anonymousRead = await anonymous.from("entries").select("*");
  assert.ok(anonymousRead.error, "Anonymous database access is rejected.");
  await renameCategory(a.client, a.id, salary.id, "Paycheck");
  assert.equal((await a.client.from("entries").select("category:categories(label)").eq("id", row.id).single()).data.category.label, "Paycheck", "Renames update historical entry labels.");
  assert.equal((await b.client.from("categories").select("*").eq("id", salary.id)).data.length, 0, "Categories are private to their account.");
  const foreignCategoryUpdate = await b.client.from("categories").update({ label: "Hijacked" }).eq("id", salary.id).select();
  assert.deepEqual(foreignCategoryUpdate.data, [], "Another account cannot rename a category.");
  assert.equal((await b.client.from("categories").select("label").eq("kind", "income").eq("label", "Salary").single()).data.label, "Salary", "Default categories are independent per account.");
  assert.ok((await a.client.from("categories").update({ kind: "expense" }).eq("id", salary.id)).error, "The category's fixed type cannot be changed.");
  assert.ok((await a.client.from("categories").insert({ label: "Paycheck", kind: "income", user_id: b.id })).error, "A category cannot be created for another account.");
  const aSession = (await a.client.auth.getSession()).data.session;
  const bSession = (await b.client.auth.getSession()).data.session;
  const switchedRequest = createClient(status.API_URL, status.ANON_KEY, {
    ...options,
    global: {
      fetch: async (input, init) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if ([
          "/rest/v1/categories", "/rest/v1/monthly_notes",
          "/rest/v1/rpc/save_annual_budget", "/rest/v1/rpc/list_annual_budgets",
        ].includes(url.pathname) && init?.method === "POST") {
          const headers = new Headers(init.headers);
          headers.set("Authorization", `Bearer ${bSession.access_token}`);
          return fetch(input, { ...init, headers });
        }
        return fetch(input, init);
      },
    },
  });
  await switchedRequest.auth.setSession({ access_token: aSession.access_token, refresh_token: aSession.refresh_token });
  const switchId = randomUUID();
  await assert.rejects(createCategory(switchedRequest, a.id, { id: switchId, label: "Switched account fixture", kind: "expense" }));
  await assert.rejects(saveMonthlyNote(switchedRequest, a.id, { month: "2026-12", text: "Switched account fixture" }));
  assert.deepEqual(await readNote(b.client, b.id, "2026-12"), { month: "2026-12", text: "" }, "A delayed save authenticated as another user cannot land in that user's account.");
  assert.deepEqual((await b.client.from("categories").select("id").eq("id", switchId)).data, [], "A delayed create authenticated as another user cannot land in that user's account.");
  assert.ok((await a.client.from("entries").insert({ ...row, id: randomUUID(), category_id: (await b.client.from("categories").select("id").eq("label", "Salary").single()).data.id })).error, "Cross-owner category assignment is rejected at the database boundary.");

  const customInput = { id: randomUUID(), label: "Travel", kind: "expense" };
  await createCategory(a.client, a.id, customInput);
  await createCategory(a.client, a.id, customInput);
  await assert.rejects(createCategory(a.client, a.id, { ...customInput, label: "Different" }), /different details/);
  const custom = await a.client.from("categories").select("*").eq("id", customInput.id).single();
  assert.equal(custom.error, null, "Owners can add categories with valid defaults.");
  assert.equal(custom.data.archived, false);
  assert.equal(custom.data.color, "#9ab391");
  assert.ok((await a.client.from("categories").insert({ label: "travel", kind: "income" })).error, "Category names are unique without regard to case or type.");
  assert.ok((await a.client.from("categories").insert({ label: " ", kind: "expense" })).error, "Blank category names are rejected.");
  const historyId = randomUUID();
  assert.equal((await a.client.from("entries").insert({ ...row, id: historyId, category_id: custom.data.id })).error, null);
  await setCategoryArchived(a.client, a.id, custom.data.id, true);
  assert.ok((await a.client.from("entries").insert({ ...row, id: randomUUID(), category_id: custom.data.id })).error, "Removed categories cannot be assigned to new entries.");
  assert.ok((await a.client.from("entries").update({ category_id: custom.data.id }).eq("id", row.id)).error, "Removed categories cannot be newly assigned during an edit.");
  assert.equal((await a.client.from("entries").update({ amount_cents: 25 }).eq("id", historyId)).error, null, "An existing removed category can remain while other fields are edited.");
  assert.equal((await a.client.from("entries").update({ amount_cents: -25 }).eq("id", historyId)).error, null, "An existing removed expense category can retain a refund during an edit.");
  const history = await a.client.from("entries").select("amount_cents,category:categories(label,archived)").eq("id", historyId).single();
  assert.equal(history.data.amount_cents, -25);
  assert.deepEqual(history.data.category, { label: "Travel", archived: true }, "Removing a category preserves linked history.");
  assert.ok((await a.client.from("categories").delete().eq("id", custom.data.id)).error, "Category removal cannot hard-delete history.");
  const allCategories = await fetchCategories(a.client, a.id, new AbortController().signal);
  assert.equal(allCategories.find((category) => category.id === custom.data.id).archived, true, "Category gateway retains removed definitions for history and settings.");
  await setCategoryArchived(a.client, a.id, custom.data.id, false);
  assert.equal((await a.client.from("entries").delete().eq("id", historyId)).error, null);

  await setCategoryArchived(a.client, a.id, salary.id, true);
  assert.equal((await a.client.from("entries").update({ amount_cents: 10026 }).eq("id", row.id)).error, null, "An existing removed income category can retain a positive amount during an edit.");
  assert.ok((await a.client.from("entries").update({ amount_cents: -1 }).eq("id", row.id)).error, "Retaining a removed income category cannot bypass its positive amount rule.");
  assert.equal((await a.client.from("entries").select("amount_cents").eq("id", row.id).single()).data.amount_cents, 10026, "A rejected removed-category edit preserves the saved amount.");
  assert.equal((await a.client.from("entries").update({ amount_cents: row.amount_cents }).eq("id", row.id)).error, null);
  await setCategoryArchived(a.client, a.id, salary.id, false);

  const groceries = categories.find((category) => category.label === "Groceries");
  const brokerage = categories.find((category) => category.label === "Brokerage");
  const refund = {
    id: randomUUID(), date: "2026-10-06", categoryId: groceries.id,
    amountCents: -1230, description: "Refund fixture",
  };
  await insertEntries(a.client, a.id, [refund]);
  await insertEntries(a.client, a.id, [refund]);
  await assert.rejects(insertEntries(a.client, a.id, [{ ...refund, amountCents: -1231 }]), /different details/);
  const refundRead = (await fetchEntries(a.client, a.id, null, null, new AbortController().signal)).find((entry) => entry.id === refund.id);
  assert.equal(refundRead.amountCents, -1230, "The gateway reads signed expense cents after an idempotent retry.");
  assert.equal(refundRead.category.kind, "expense", "Refunds retain their expense category type.");
  await updateEntry(a.client, a.id, { ...refund, amountCents: -456 });
  assert.equal((await fetchEntries(a.client, a.id, null, null, new AbortController().signal)).find((entry) => entry.id === refund.id).amountCents, -456, "Refund edits persist and decode through the public gateway.");

  const investmentId = randomUUID();
  assert.equal((await a.client.from("entries").insert({ ...row, id: investmentId, category_id: brokerage.id })).error, null);
  for (const [category, existingId] of [[salary, row.id], [brokerage, investmentId]]) {
    assert.ok((await a.client.from("entries").insert({ ...row, id: randomUUID(), category_id: category.id, amount_cents: -1 })).error, `Negative ${category.kind} inserts are rejected.`);
    assert.ok((await a.client.from("entries").update({ amount_cents: -1 }).eq("id", existingId)).error, `Negative ${category.kind} edits are rejected.`);
    assert.ok((await a.client.from("entries").update({ category_id: category.id }).eq("id", refund.id)).error, `A refund cannot be reassigned to ${category.kind}.`);
  }
  const boundsRows = [99_999_999_999, -99_999_999_999].map((amount_cents) => ({
    ...row, id: randomUUID(), category_id: groceries.id, amount_cents,
  }));
  assert.equal((await a.client.from("entries").insert(boundsRows)).error, null, "Both absolute amount boundaries are valid expenses.");
  assert.deepEqual(
    (await fetchEntries(a.client, a.id, null, null, new AbortController().signal))
      .filter((entry) => boundsRows.some((row) => row.id === entry.id))
      .map((entry) => entry.amountCents).sort((a, b) => a - b),
    [-99_999_999_999, 99_999_999_999],
    "Both amount boundaries survive database readback.",
  );
  for (const amount_cents of [0, 100_000_000_000, -100_000_000_000]) {
    assert.ok((await a.client.from("entries").insert({ ...row, id: randomUUID(), category_id: groceries.id, amount_cents })).error, "Zero and out-of-bounds expense inserts are rejected.");
    assert.ok((await a.client.from("entries").update({ amount_cents }).eq("id", refund.id)).error, "Zero and out-of-bounds expense edits are rejected.");
  }
  assert.equal((await a.client.from("entries").select("amount_cents,category_id").eq("id", refund.id).single()).data.amount_cents, -456, "Rejected edits do not alter the refund amount.");
  assert.equal((await a.client.from("entries").select("category_id").eq("id", refund.id).single()).data.category_id, groceries.id, "Rejected reassignments do not alter the refund category.");
  assert.equal((await a.client.from("entries").delete().in("id", [refund.id, investmentId, ...boundsRows.map((row) => row.id)])).error, null, "Refund fixtures are removed before pagination checks.");

  const duplicate = await a.client.from("entries").insert(row);
  assert.equal(duplicate.error.code, "23505", "Retry cannot duplicate an entry or overwrite it.");
  const input = { id: row.id, date: row.occurred_on, categoryId: row.category_id, amountCents: row.amount_cents, description: row.description };
  await insertEntries(a.client, a.id, [input]);
  await assert.rejects(insertEntries(a.client, a.id, [{ ...input, amountCents: 1 }]), /different details/);
  assert.equal((await a.client.from("entries").select("amount_cents").eq("id", row.id).single()).data.amount_cents, 10025, "A changed retry cannot overwrite the saved entry.");
  const goodId = randomUUID();
  const badBatch = await a.client.from("entries").insert([
    { ...row, id: goodId, category_id: groceries.id, amount_cents: -1230 },
    { ...row, id: randomUUID(), amount_cents: -1 },
  ]);
  assert.ok(badBatch.error, "Invalid amounts fail at the database boundary.");
  const afterRollback = await a.client.from("entries").select("*").eq("id", goodId);
  assert.deepEqual(afterRollback.data, [], "A malformed batch rolls back its valid refund too.");

  const many = Array.from({ length: 1005 }, () => ({ ...row, id: randomUUID(), amount_cents: 1, description: "Pagination fixture" }));
  assert.equal((await a.client.from("entries").insert(many)).error, null);
  const oldRow = { ...row, id: randomUUID(), occurred_on: "2024-09-01", amount_cents: 1000, description: "History fixture" };
  assert.equal((await a.client.from("entries").insert(oldRow)).error, null);
  const newestRow = { ...row, id: "00000000-0000-4000-8000-000000000001", amount_cents: 1, description: "Newest same-date input fixture" };
  assert.equal((await a.client.from("entries").insert(newestRow)).error, null);
  const bSalary = (await b.client.from("categories").select("id").eq("label", "Salary").single()).data.id;
  const bRow = { ...oldRow, id: randomUUID(), category_id: bSalary, amount_cents: 733 };
  assert.equal((await b.client.from("entries").insert(bRow)).error, null);
  const rows = await fetchEntries(a.client, a.id, "2026-10-01", "2026-11-01", new AbortController().signal);
  assert.equal(rows.length, 1007, "All pages are required above the API response limit.");
  assert.equal(rows[0].id, newestRow.id, "The newest same-date input comes first even with a lower UUID.");
  assert.equal(rows.at(-1).id, row.id, "The oldest same-date input remains last across pages.");
  assert.equal(rows.reduce((total, entry) => total + entry.amountCents, 0), 11031);
  const allRows = await fetchEntries(a.client, a.id, null, null, new AbortController().signal);
  assert.equal(allRows.length, 1008, "All dates includes paginated history beyond the dashboard's twelve-month range.");
  assert.equal(allRows.at(-1).id, oldRow.id, "A newly input backdated entry remains below entries with a later transaction date.");
  assert.equal(allRows.reduce((total, entry) => total + entry.amountCents, 0), 12031);
  assert.deepEqual(allRows.map((entry) => entry.id), [...rows.map((entry) => entry.id), oldRow.id], "History preserves descending date and input order across pages.");
  const beforeMonth = await fetchEntries(a.client, a.id, null, "2026-10-01", new AbortController().signal);
  assert.deepEqual(beforeMonth.map((entry) => entry.id), [oldRow.id], "An upper bound remains exclusive when the lower bound is absent.");
  const afterMonth = await fetchEntries(a.client, a.id, "2026-10-01", null, new AbortController().signal);
  assert.deepEqual(afterMonth.map((entry) => entry.id), rows.map((entry) => entry.id), "A lower bound remains inclusive when the upper bound is absent.");
  const bRows = await fetchEntries(b.client, b.id, null, null, new AbortController().signal);
  assert.deepEqual(bRows.map((entry) => [entry.id, entry.amountCents]), [[bRow.id, 733]], "All-dates retrieval stays private to the current user.");
  assert.deepEqual(await fetchEntries(b.client, a.id, null, null, new AbortController().signal), [], "Another user's history remains inaccessible through the gateway.");
  const adminRows = await fetchEntries(admin, b.id, null, null, new AbortController().signal);
  assert.deepEqual(adminRows.map((entry) => entry.id), [bRow.id], "The gateway applies its explicit owner filter even when the database client bypasses RLS.");
  assert.equal((await a.client.from("entries").update({ amount_cents: 1025 }).eq("id", row.id)).error, null);
  assert.equal((await a.client.from("entries").select("amount_cents").eq("id", row.id).single()).data.amount_cents, 1025);
  assert.equal((await a.client.from("entries").delete().eq("id", row.id)).error, null);
  assert.deepEqual((await a.client.from("entries").select("*").eq("id", row.id)).data, []);
  await verifyAnnualBudgets(a, b, switchedRequest, {
    travel: customInput.id,
    groceries: groceries.id,
    shopping: categories.find((category) => category.label === "Shopping").id,
    transport: categories.find((category) => category.label === "Transport").id,
    income: salary.id,
  });
  await a.client.auth.signOut();
  assert.ok((await a.client.from("entries").select("*")).error, "Signout removes authenticated access.");
  console.log("PASS. Local auth, monthly notes save/edit/readback/retry/clear, month and account isolation, note date bounds and session-switch rejection, ledger CRUD, refund insert/edit/readback/retry, signed bounds, non-expense sign enforcement, category creation/rename/removal/restore, private defaults, fixed types, RLS/FK isolation, atomic batches, retry safety, descending date and input order, 1,007-row month pagination and 1,008-row private all-dates history.");
} finally {
  for (const id of users) {
    const { error } = await admin.auth.admin.deleteUser(id);
    if (error) throw error;
  }
}
