# My Neighbour: implementation plan (as carried out)

| Phase | What | Status |
| --- | --- | --- |
| 0. Baseline | Backend suite and lint green before changes; each repo's last commit is the checkpoint (`git log -1`), and every change is additive. | Done |
| 1. Audit | Read the customer–kitchen chat, big-event chats, taxi messages, support tickets, identity/workspaces, uploads, notifications and polling. Found that the chat unique index would reject a second chat without a customer. | Done |
| 2. Backend | Models extended (optional fields only), the chat index scoped to customer–kitchen chats, the service and routes, blocks, reports, rate limits, and admin report review. | Done |
| 3. Real time | Polling with `after`, typing, online, and delivered/read receipts (see the architecture doc). | Done |
| 4. Website | The My Neighbour page (inbox, search, chat, settings, report), plus links from the account menu, kitchen dashboard and delivery worker account. Kinyarwanda. | Done |
| 5. Safety/admin | Blocks, reports, per-person limits, first-contact limit, admin restrict/warn/dismiss with audit, and no admin access to chats. | Done |
| 6. Testing | API tests, index migration test, full suite, browser checks. | Done (see the test report) |
| 7. Phone app | The same endpoints from the Flutter app. | Not started |

## Rules followed

- No message was migrated, deleted or rewritten. Kitchen, taxi and support chats stay where they are.
- No identity replacement; the auth and workspace switching code is unchanged.
- The only database structure change is one index, replaced at start-up and documented with its undo.
