# Host and workspace implementation

## Identity and workspace foundation

The implementation is additive. Existing `Customer`, `Vendor`, `Driver`, `Admin`, and `KitchenStaff` records remain authoritative role records.

- `AccountIdentity` stores verified phone/email and links to existing role records.
- `WorkspaceMembership` grants or denies access to a customer, vendor, driver, host, admin or taxi workspace.
- One phone number, every account: `GET /identity/me` lists the customer account, every business, the delivery worker account and the host workspace on the verified phone, and `POST /identity/workspaces/:id/switch` opens one without another code. Kitchen staff resolve only to their own team membership (`staff_id`), never to the owner's identity.
- A business owner adds another restaurant or shop on the same phone with `POST /identity/businesses` (pending admin approval). `Vendor.phone` is no longer unique (`relaxVendorPhoneIndex` at boot); public sign-up still refuses a phone in use, and vendor OTP sign-in opens the oldest business.
- Existing login tokens remain role-specific. After verified phone sign-in, the identity service links eligible customer, vendor, driver and staff workspaces. Workspace switching issues only the selected role's existing token type after checking active membership.
- A verified phone is the primary cross-role link; different secondary emails do not prevent linking. Conflicting identity records are not merged. Existing role sign-in still succeeds if identity linking detects a conflict.
- Admin credentials are excluded from workspace switching; admin continues to require its password and configured 2FA.
- Host membership is active only after administrator approval.

## Migration

Dry-run:

```bash
npm run migrate:identity
```

Execute:

```bash
npm run migrate:identity:execute
```

The migration never deletes or rewrites existing account records. It creates central identities and memberships, reports conflicts, and only links vendor/driver records to a customer when the identifier and normalized name match. Same-phone records with no ownership evidence remain unlinked.

Rollback is not a destructive database rewrite. Before rollout, export a MongoDB backup. To disable the additive feature, stop exposing the identity/host routes and leave existing role login routes unchanged. Any migration-created `AccountIdentity` and `WorkspaceMembership` documents can be removed only after verifying they are not used by a live host or partnership record.

## Host workflows

Hosts apply through `POST /api/v1/host/apply`. A host remains `pending` until an administrator approves it. Approved hosts receive a host workspace membership.

Host and restaurant terms are stored in `HostPartnership`. Both parties must accept before the status becomes `active`. Hosting events use `HostEvent`; earnings are created only after an administrator verifies completion.

`HostReferralCode` looks codes up by their SHA-256 hash and also keeps the code itself, so the host can see, copy and share it again (it is a public share code, not a secret). Codes expire exactly 24 hours after creation and work for many customers. Referral redemption is attached to the order before payment. A paid online order creates a `pending` `HostEarning`; it becomes `available` when the order completes (settlement `releaseOrder`), and a refund reverses it. Paid table and counter invoices count at once; events count when an admin verifies them, with no code needed. The earning source ID and type are unique, preventing duplicate commissions. **The business pays its hosts** (`hostChargeService`): when an earning becomes available its amount is taken from that business's KitchenLink balance (`host_charge`); if the balance is short, the rest is taken from its next earnings (after every settlement, and at boot), and the host can withdraw an earning only once it is fully paid in. An earning reversed before the host is paid goes back to the business (`host_charge_return`); one reversed after the host was paid is kept back from the host's next payout and then returned to the business. The platform books carry it: host money held = `host_charge - host_charge_return - host_payout`, and an admin-completed host payout is cash out (`host_payout`).

Refunded unpaid referral earnings are reversed. If the referred earning was already paid, it remains recorded as paid and creates an outstanding recovery amount; future host withdrawals are limited by available earnings minus that amount. Event and referral earnings are kept apart from vendor and driver earnings, and are on the platform books through the host entries above.

## Deployment

1. Deploy backend and frontend from this workspace.
2. Run `npm run migrate:identity`.
3. Review the JSON conflict report.
4. Use `npm run migrate:identity:execute` only after review.
5. Approve or reject host applications from the admin APIs.
6. Verify MongoDB backup and restore procedures before enabling host payouts.

## Known limitations

- Identity conflicts are intentionally left unlinked for manual review; the service will not merge records based only on overlapping email/phone fields.
- Workspace migration remains dry-run by default; review its report and back up MongoDB before executing.
- Dining-table and cash counter referral attribution uses the invoice/bill as the qualifying transaction, so split seat payments generate one earning per paid bill.
- Host withdrawal requests conditionally reserve whole available earning records and await admin completion or failure. Failed payouts return those records to available. Refund recovery is deducted from the withdrawable balance.
- Referral redemption counts are claimed once per invoice, so repeated seat-payment attempts cannot count the same bill more than once.
- The Flutter customer profile, vendor workspace menu, and delivery-worker account screen use the workspace APIs. Host access remains a customer workspace, and admin stays outside workspace switching.
