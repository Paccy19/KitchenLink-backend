# My Neighbour: architecture

My Neighbour lets any two people on KitchenLink message each other: customers, kitchen owners and team members, delivery workers and hosts. Phone numbers, emails and account ids are never shown.

## What it builds on (nothing was replaced)

| Existing piece | How My Neighbour uses it |
| --- | --- |
| `AccountIdentity` (one phone number, many accounts) | Is the person. A new optional `neighbour` sub-document holds their display name, username, public `handle`, search and online settings and any admin restriction. |
| `requireIdentityAuth` | Accepts a customer, kitchen or delivery worker token and resolves it to the identity, so My Neighbour works in every workspace and keeps working after switching account. |
| `ChatConversation` / `ChatMessage` | Direct chats are stored here with `category: 'direct'`, `members[]` and a unique `participant_key`. Customer–kitchen and big-event chats are unchanged (no category). |
| Upload checks (`middleware/upload.js`, `fileSignature`, `sharp`) | Photos and PDFs are checked by content and stripped of metadata, then kept in `private-uploads/` (never public). |
| `notificationService` | A new message notifies the person's customer, delivery worker or kitchen account (once per unread batch). |
| `adminActionLogService` | Admin decisions on reports are audited. |
| Rate limiter, `rejectOperatorKeys`, `ApiError` | Same as every other endpoint. |

## The unified inbox

`GET /neighbour/conversations` merges, newest first:

- **direct**: My Neighbour chats (read and answered here);
- **order**: customer–kitchen chats, as customer and as kitchen owner;
- **event**: big-event (special delivery) negotiation chats;
- **taxi**: taxi ride messages (`TaxiBooking.messages`);
- **support**: the person's support tickets.

The last four are `read_only` links (`open_url`) to the screens that already answer them. Their data and behaviour are untouched.

## Real time without sockets

The project has no sockets and polls everywhere, so My Neighbour polls too:

| What | How often |
| --- | --- |
| An open chat | every 4 s (`after=<date>` returns only new messages) |
| The inbox | every 10 s |
| The menu badge | every 30 s |

- **Typing:** a POST every ~3 s while writing; it shows for 6 s.
- **Online:** activity in the last 2 minutes, when the person allows it.
- **Delivered:** set when the person's inbox or badge polls.
- **Read:** set when they open the chat.

**Future option.** Add a Server-Sent Events stream (`GET /neighbour/stream`) that pushes "something changed" and lets clients refetch. This needs no client rewrite, and polling stays as the fallback. With more than one API server, it would need a shared pub/sub (for example Redis), just as the in-memory rate limits would.

## Where the code is

| Layer | Files |
| --- | --- |
| Backend | `src/routes/neighbourRoutes.js`<br>`src/services/neighbourService.js`<br>`src/models/NeighbourBlock.js`, `NeighbourReport.js`<br>`src/scripts/migrateNeighbour.js`<br>admin routes in `src/routes/adminRoutes.js` |
| Website | `src/pages/NeighbourPage.jsx`<br>`src/api/neighbourApi.js`<br>`src/pages/admin/AdminNeighbourReportsPage.jsx` |
| Website entry points | the account menu<br>kitchen dashboard → My Neighbour<br>delivery worker → My account → My Neighbour |
| Demo server | `src/demo/server.js` |
| Phone app | Not built yet. It can use the same endpoints with any role's token. |
