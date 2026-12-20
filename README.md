# HireFit

AI CV-to-job matcher for job seekers in the Gulf. Upload a CV (PDF, Word or text), add a job description, and get a match score, missing ATS keywords, rewritten bullet points and a tailored cover letter in English, French or Arabic.

## How it fits together

| Part | Where | What it does |
|---|---|---|
| Website | GitHub Pages (`index.html`, legal pages) | UI, PDF/Word text extraction in the browser, email sign-in |
| Accounts + credits | Supabase project `hirefit` | `profiles`, `scans`, `payments` tables with row-level security |
| AI analysis | Supabase Edge Function `analyze` | Checks credits server-side, calls the AI (Gemini first, then Groq, then Anthropic — whichever keys are set), hides premium sections for free users |
| Admin | `admin.html` | Dashboard for admins: users, scans, payments, give credits. Admins get unlimited full scans |
| Payments | Polar checkout links (`?reference_id=<user id>`) → Edge Function `polar-webhook` | Verifies the Polar signature, adds 10 credits per pack or activates Unlimited |

## Configuration

Edit the `CONFIG` block near the bottom of `index.html` (checkout links, prices, support email).

Edge Function secrets (Supabase → Edge Functions → Secrets):

- `GEMINI_API_KEY`: free key from aistudio.google.com (tried first)
- `GROQ_API_KEY`: free key from console.groq.com (backup)
- optional `ANTHROPIC_API_KEY`: from console.anthropic.com (paid, last backup)
- `POLAR_WEBHOOK_SECRET`: the secret of the Polar webhook endpoint (URL: `https://alaritwfzhhpxpihusss.supabase.co/functions/v1/polar-webhook`, format Raw, events: order.paid and subscription.*)
- In `index.html` CONFIG: `PADDLE_TOKEN` (client-side token) and the same two price IDs
- `LS_ACCEPT_TEST_MODE`: set to `false` at launch so test purchases stop granting credits
- optional `GEMINI_MODEL` (default `gemini-flash-latest`), `GROQ_MODEL` (default `openai/gpt-oss-120b`), `ANTHROPIC_MODEL` (default `claude-sonnet-5-5`), `PACK_CREDITS` (default 10)
