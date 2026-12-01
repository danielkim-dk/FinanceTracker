"use client";

import { useState, type FormEvent } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { deleteAnnualBudget, fetchAnnualBudgets, saveAnnualBudget } from "@/lib/finance-api";
import {
  budgetProgress,
  formatBudgetCents,
  money,
  parseBudgetLabel,
  parseBudgetLimit,
  type AnnualBudget,
  type BudgetInput,
  type BudgetProgress,
  type Category,
} from "@/lib/finance";

const budgetYears = Array.from({ length: 201 }, (_, index) => 2100 - index);

export function BudgetProgressBar({
  budget,
  progress,
  categories,
  onEdit,
  onDelete,
  disabled,
}: {
  budget: AnnualBudget;
  progress: BudgetProgress;
  categories: Category[];
  onEdit: () => void;
  onDelete: () => void;
  disabled?: boolean;
}) {
  const linked = categories.filter((category) => budget.categoryIds.includes(category.id));
  const limit = money(budget.limitCents);
  const { status, percentUsed } = progress;
  return (
    <article className="budget-row" data-status={status}>
      <div className="budget-row-heading">
        <h3>{budget.label}</h3>
        <div className="budget-row-actions">
          <Button variant="ghost" size="icon-sm" aria-label={`Edit ${budget.label}`} onClick={onEdit} disabled={disabled}>
            <Pencil />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={`Delete ${budget.label}`} onClick={onDelete} disabled={disabled}>
            <Trash2 />
          </Button>
        </div>
      </div>
      {linked.length > 0 && (
        <ul className="budget-category-chips" aria-label="Linked expense categories">
          {linked.map((category) => (
            <li key={category.id}>
              {category.label}{category.archived && <small>Removed</small>}
            </li>
          ))}
        </ul>
      )}
      <div className="budget-spend">
        {status === "unlinked" ? (
          <span>Link expense categories to track spending</span>
        ) : (
          <>
            <span>
              {status === "empty"
                ? "No matching expenses this year"
                : `${formatBudgetCents(budget.netSpentCents)} net spent`}
            </span>
            <span className="budget-percent">{percentUsed}</span>
          </>
        )}
      </div>
      <progress
        aria-label={`${budget.label} budget used`}
        aria-valuetext={status === "over" ? `${percentUsed} used, over budget` : `${percentUsed} used`}
        max={budget.limitCents}
        value={Math.min(budget.limitCents, Math.max(0, progress.barValueCents))}
      />
      <div className="budget-balance">
        <span>{limit} annual limit</span>
        {status === "over" ? (
          <strong>{formatBudgetCents(progress.overCents)} over budget</strong>
        ) : status !== "unlinked" && (
          <span>{formatBudgetCents(progress.remainingCents)} remaining</span>
        )}
      </div>
    </article>
  );
}

type BudgetForm = { type: "form"; id: string; year: number; budget?: AnnualBudget };
type BudgetDialog = BudgetForm | { type: "delete"; budget: AnnualBudget };
type BudgetOperation =
  | { type: "create" | "edit"; budget: BudgetInput }
  | { type: "delete"; budget: AnnualBudget };

export function AnnualBudgetsPanel({
  client,
  uid,
  year,
  onYearChange,
  categories,
}: {
  client: SupabaseClient;
  uid: string;
  year: number;
  onYearChange: (year: number) => void;
  categories: Category[];
}) {
  const [dialog, setDialog] = useState<BudgetDialog | null>(null);
  const queryClient = useQueryClient();
  const budgets = useQuery({
    queryKey: ["annual-budgets", uid, year],
    queryFn: ({ signal }) => fetchAnnualBudgets(client, uid, year, signal),
    staleTime: 30_000,
  });
  const mutation = useMutation({
    mutationFn: (operation: BudgetOperation) =>
      operation.type === "delete"
        ? deleteAnnualBudget(client, uid, operation.budget.id)
        : saveAnnualBudget(client, uid, operation.type, operation.budget),
    onSuccess: async (_result, { budget }) => {
      await queryClient.invalidateQueries({ queryKey: ["annual-budgets", uid, budget.year] });
    },
  });
  const closeDialog = () => setDialog(null);

  return (
    <Card className="chart-panel annual-budgets-panel" aria-label="Annual budgets">
      <div className="budget-toolbar">
        <h2>Annual budgets</h2>
        <div className="budget-toolbar-actions">
          <label>
            Budget year
            <select className="compact-select" value={year} onChange={(event) => onYearChange(Number(event.target.value))}>
              {budgetYears.map((option) => <option key={option}>{option}</option>)}
            </select>
          </label>
          <Button size="sm" onClick={() => setDialog({ type: "form", id: crypto.randomUUID(), year })} disabled={mutation.isPending}>
            <Plus /> Add budget
          </Button>
        </div>
      </div>
      {budgets.isPending && <p className="budget-state" role="status">Loading budgets…</p>}
      {budgets.isError && (
        <div className="budget-query-error">
          <p className="form-error" role="alert">
            {budgets.data ? "Couldn’t refresh budgets. Showing the last saved totals." : budgets.error.message}
          </p>
          <Button variant="outline" size="sm" disabled={budgets.isFetching} onClick={() => void budgets.refetch()}>
            Try again
          </Button>
        </div>
      )}
      {budgets.data?.length === 0 && <p className="budget-state">No budgets for {year} yet.</p>}
      {budgets.data?.map((budget) => (
        <BudgetProgressBar
          key={budget.id}
          budget={budget}
          progress={budgetProgress(budget)}
          categories={categories}
          disabled={mutation.isPending}
          onEdit={() => setDialog({ type: "form", id: budget.id, year: budget.year, budget })}
          onDelete={() => setDialog({ type: "delete", budget })}
        />
      ))}
      {dialog?.type === "form" && (
        <BudgetFormDialog
          key={dialog.id}
          form={dialog}
          categories={categories}
          pending={mutation.isPending}
          onClose={closeDialog}
          onSave={(budget) => mutation.mutateAsync({ type: dialog.budget ? "edit" : "create", budget })}
        />
      )}
      {dialog?.type === "delete" && (
        <DeleteBudgetDialog
          budget={dialog.budget}
          pending={mutation.isPending}
          onClose={closeDialog}
          onDelete={() => mutation.mutateAsync({ type: "delete", budget: dialog.budget })}
        />
      )}
    </Card>
  );
}

function BudgetFormDialog({
  form,
  categories,
  pending,
  onClose,
  onSave,
}: {
  form: BudgetForm;
  categories: Category[];
  pending: boolean;
  onClose: () => void;
  onSave: (budget: BudgetInput) => Promise<void>;
}) {
  const { budget, id, year } = form;
  const [label, setLabel] = useState(budget?.label ?? "");
  const [limit, setLimit] = useState(budget ? (budget.limitCents / 100).toFixed(2) : "");
  const [categoryIds, setCategoryIds] = useState(budget?.categoryIds ?? []);
  const [error, setError] = useState("");
  const expenseCategories = categories
    .filter((category) => category.kind === "expense" && (!category.archived || budget?.categoryIds.includes(category.id)))
    .sort((first, second) => first.sortOrder - second.sortOrder);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setError("");
    try {
      await onSave({ id, year, label: parseBudgetLabel(label), limitCents: parseBudgetLimit(limit), categoryIds });
      onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t save the budget. Try again.");
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <DialogContent className="edit-dialog" showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>{budget ? "Edit budget" : "Add budget"} · {year}</DialogTitle>
          <DialogDescription>
            Choose which expense categories count toward this annual limit. You can link categories later.
          </DialogDescription>
        </DialogHeader>
        <form className="budget-form" onSubmit={submit}>
          <div className="budget-form-fields">
            <label>
              Budget name
              <Input value={label} required disabled={pending} onChange={(event) => setLabel(event.target.value)} />
            </label>
            <label>
              Annual limit (USD)
              <Input value={limit} inputMode="decimal" required disabled={pending} onChange={(event) => setLimit(event.target.value)} />
            </label>
          </div>
          <fieldset className="budget-category-fieldset" disabled={pending}>
            <legend>Expense categories</legend>
            <div className="budget-category-options">
              {expenseCategories.length === 0 && <p>No expense categories available.</p>}
              {expenseCategories.map((category) => (
                <label key={category.id}>
                  <input
                    type="checkbox"
                    checked={categoryIds.includes(category.id)}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setCategoryIds((ids) => checked ? [...ids, category.id] : ids.filter((id) => id !== category.id));
                    }}
                  />
                  <span>{category.label}</span>
                  {category.archived && <small>Removed</small>}
                </label>
              ))}
            </div>
          </fieldset>
          <p className="budget-form-hint">Add or restore expense categories in Account &amp; settings → Categories.</p>
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="dialog-actions">
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={pending}>{pending ? "Saving…" : "Save budget"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteBudgetDialog({
  budget,
  pending,
  onClose,
  onDelete,
}: {
  budget: AnnualBudget;
  pending: boolean;
  onClose: () => void;
  onDelete: () => Promise<void>;
}) {
  const [error, setError] = useState("");
  async function remove() {
    if (pending) return;
    setError("");
    try {
      await onDelete();
      onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t delete the budget. Try again.");
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <DialogContent showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>Delete this budget?</DialogTitle>
          <DialogDescription>
            Delete {budget.label} for {budget.year}. Your existing transactions and categories will stay in Penny.
          </DialogDescription>
        </DialogHeader>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <Button variant="outline" disabled={pending} onClick={onClose}>Keep budget</Button>
          <Button variant="destructive" disabled={pending} onClick={() => void remove()}>
            <Trash2 /> {pending ? "Deleting…" : "Delete budget"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
