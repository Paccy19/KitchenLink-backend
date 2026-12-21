# My Neighbour: deployment and rollback

## Deploy

1. Push the backend and website (`main`); the hosting redeploys both.
2. At start-up the backend runs `scripts/migrateNeighbour.js` before the other chat index work:
   - It drops `one_chat_per_pair_or_request` and creates `one_kitchen_chat_per_pair_or_request` (same keys, scoped to customer–kitchen chats) and `one_direct_chat_per_pair`.
   - It gives up to 5000 identities a My Neighbour profile (name, random handle).
   - The log line is `Chats: the one-chat-per-pair index now covers customer–kitchen chats only (My Neighbour)`.
3. No data is moved or rewritten, and no environment variable is needed.

## Check after deploy

- Without a token, `GET /api/v1/neighbour/me` returns **401**.
- Signed in, the menu shows "My Neighbour". Search for a person and send a message; the other person sees it within about 10 s.
- `/admin-dashboard/support/neighbour` lists reports.
- Old customer–kitchen chats still open from Help → Kitchens.

## Rollback

- **Code:** revert the commits and redeploy. Kitchen chats keep working with the new index, which has the same uniqueness for them.
- **Index (only if needed):** drop `one_kitchen_chat_per_pair_or_request` and `one_direct_chat_per_pair`, then create `{ customer_id: 1, vendor_id: 1, special_delivery_request_id: 1 }` unique as `one_chat_per_pair_or_request`. This works only once no direct chats exist. To keep them, export them first: `{ category: 'direct' }` in `chatconversations`, plus their `chatmessages`.
- **Data:** the new fields and collections (`neighbour`, `neighbourblocks`, `neighbourreports`) are ignored by older code, so leaving them is safe.

## Admin approval switch (same release)

- The live default is **off** (`APPROVALS_REQUIRED` unset). At start-up and when switched off, everything waiting is approved.
- To turn approval back on: an owner opens Settings → Admin approval → Turn approval on.
- Setting `APPROVALS_REQUIRED=true` makes "on" the default for a fresh database; an admin's saved choice always wins.
