# Tropical Distillery team expenses

Employees submit work expenses with a photo of the receipt and get paid back.
Each person has their own login and can see how much of their budget is left.
The admin approves or declines claims, marks them paid, and sees spending by
person and by category against each person's budget.

It's built the same way as the team merch store: Node 20.12+, no framework,
one Postgres database on Render.

## What everyone sees

**Employees** (`/expenses`)
- Submit an expense: amount, date, where, category, what it was for, and a
  receipt. They can take a photo on their phone or choose an image or PDF.
  Photos are shrunk before they upload.
- See their budget for the month, quarter or year: what's used, what's still
  waiting and what's left. They're warned before submitting something that
  goes over, but can still submit it.
- Follow each claim from waiting to approved to paid. They can change or
  withdraw a claim while it's waiting, and fix and resubmit a declined one.

**Admin** (`/admin`, opened with `ADMIN_PASSWORD`)
- **To approve:** claims oldest first, with the receipt, and warnings for no
  receipt, a possible duplicate, over 90 days old, or over budget. Approve or
  decline one at a time or in bulk. Declining needs a reason, which is
  emailed to the employee.
- **To pay:** approved claims totalled per person. Mark them paid with a
  payment reference, and download a CSV for payroll.
- **Spending:** spending by person and by category for any period, with each
  person's budget.
- **All claims:** search, filter and download as CSV.
- **Team & budgets:** add people, send invites, set or change budgets, give
  out a personal code, or remove someone. You can also load budgets in bulk
  by pasting from a spreadsheet or choosing a CSV file, one person per line:

      Jane Smith, jane@tropicaldistillery.com, 500, monthly
      luis@tropicaldistillery.com, 1500, quarterly

## Sign-in

Same as the merch store. The admin adds people and sends each an invite link
(it works once and lasts 14 days), and each person creates their own
password. Anyone who'd rather not wait for the email can use the personal
code shown in the admin console (e.g. `tropical-jane-4821`). A new invite
resets a forgotten password. Removing someone signs them out at once; their
claims stay.

## Running it locally

    cp .env.example .env    # set ADMIN_PASSWORD
    npm install
    npm start               # http://localhost:4200
    npm test

Without `DATABASE_URL`, data and receipts are kept in `./data`.

## Putting it online (Render)

1. In Render choose **New → Blueprint** and pick this repository.
   `render.yaml` creates the `tropical-expenses` web service and the
   `tropical-expenses-db` Postgres database. Receipts are stored in the
   database too.
2. When asked, enter `ADMIN_PASSWORD` (at least 12 characters).
3. Optional, under the service's **Environment**:
   - `RESEND_API_KEY`, `EXPENSE_EMAIL_FROM` (on a domain verified in Resend),
     `EXPENSE_EMAIL_TO` (who gets new-claim alerts) to turn on emails.
     You can reuse the merch store's Resend key.
   - `PUBLIC_URL`, e.g. `https://expenses.tropicaldistillery.com`, so links
     in emails work.
4. To use your own domain, add it under the service's **Settings → Custom
   Domains** and add the CNAME record Render shows you.

Secrets live only in Render's Environment page, never in this repository.
