# My Neighbour: test report (18 December 2026)

## Automated

| Suite | Result |
| --- | --- |
| Backend full suite (`npm test`) | **463 / 463 pass** |
| Backend lint (`npm run lint`) | Clean |
| Website build (`vite build`) | Builds |
| Phone app (`flutter test`, `flutter analyze`) | 180 pass; 0 errors (16 infos, unchanged) |

### New tests

`test/api/neighbour.test.js` has five tests, all passing.

1. **Search**
   - Finds people by name and by `@username`.
   - Answers contain only handle, name, username, online and available, with no phone or id.
   - Phone digits find nobody.
   - The 2-letter minimum and sign-in are required.
   - Usernames are unique, and reserved names and phone-like names are refused.
   - Hidden people and switched-off accounts don't appear.
2. **Direct chats between roles (a customer and a delivery worker)**
   - Opened by both at the same moment, it is still one chat.
   - Messaging yourself is refused.
   - Receipts go sent → delivered → read, with unread counts.
   - Typing shows, and `after` polling returns only new messages.
   - Archive works, and a new message un-archives.
   - Outsiders get 404.
3. **Attachments**
   - A PNG is accepted and served only to members, with the right type.
   - A web page renamed `.png` is refused, and so is a shell script.
4. **Safety**
   - The first-contact limit applies (5 messages).
   - A block stops sending and opening chats, and hides the blocker from search; unblocking restores it.
   - Reporting someone else's message works; your own is refused.
   - An admin without `neighbour:read` gets 403.
   - The admin report shows only the reported message.
   - Direct chats are absent from `/admin/chats` (list 404, detail 404).
   - Restrict blocks sending, is audited, and a second decision gets 409; lifting the restriction restores sending.
5. **Existing chats**
   - A customer–kitchen chat still lists and opens on `/chats`.
   - It appears in the unified inbox as a read-only link.
   - Ids of one kind don't work on the other's endpoints.

`test/api/migrateNeighbour.test.js`:
- On a database with the old index (as live) and an existing kitchen chat, the old index is replaced and the chat is kept.
- A duplicate kitchen chat is still refused.
- Several direct chats fit, and a duplicate direct chat is refused.
- A second run changes nothing.

`test/unit/serializers.snapshot.test.js` was updated for the two new admin permissions only (four added lines).

## Browser checks (local backend and website, real sign-ins)

- **Two customers:**
  - The account menu shows My Neighbour.
  - Search finds the other person and shows no phone number.
  - The chat opens; a text and a PDF are sent.
  - The other person's inbox lists the chat; they read and reply.
  - Read ticks show; a report is sent; a username is saved; search by `@username` works.
- **Phone size (390 px):**
  - The inbox and the chat fit with no sideways scroll.
  - The back button works.
  - The message box sits above the bottom menu. This was fixed during the check: at first it was hidden behind the menu.
- **Desktop:** all category filters are visible. This was fixed during the check: at first they were cut off in a scrolling row.
- **Kinyarwanda:** the page title shows in Kinyarwanda.
- **Kitchen dashboard:**
  - A kitchen was added on the same number and approved at once (approval off).
  - Switch account gave the kitchen token.
  - The kitchen menu shows My Neighbour, and the page opens inside the dashboard.
- **Admin:**
  - The Support → My Neighbour reports tab shows the report with only the reported message; "Warn" saved the decision.
  - Settings → Admin approval switches on and off. While on, a new shop was pending; switching off approved it (`released.businesses: 1`).
- No page errors.

## Not checked by hand

- The delivery worker's "My Neighbour" button in My account. The same page is covered by the customer and kitchen checks, and a delivery worker's token is covered by the API tests.
- Big-event, taxi and support links in the inbox: covered by code only; the order link is covered by a test.
- The demo build (`npm run demo`) My Neighbour screens.
- The phone app has no My Neighbour screen yet.
