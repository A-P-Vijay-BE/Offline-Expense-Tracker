# 📱 SMS Integration — Thanneer Murai Reminder

Automatic SMS notifications for water rotation reminders, sent to 3 family members at 05:30 PM IST on eligible reminder dates.

## Architecture

```
Existing Thanneer Murai Logic (unchanged)
              │
              ▼
Existing Cloudflare Worker Cron
       Every 3 hours (UTC 0,3,6,9,12,15,18,21)
       Checks IST 5:30 PM window at UTC 12:00
              │
       ┌──────┴──────┐
       │             │
       ▼             ▼
 Existing Push    SMS Service
 Notification     (NEW — isolated)
 (unchanged)          │
                      ▼
              CircuitDigest Cloud API
              (Free: 15/day, 100/month)
                      │
               ┌──────┼──────┐
               │      │      │
              Self  Father  Mother
```

**Key design**: SMS is a **separate channel** that runs alongside push notifications. Failures in one channel never affect the other.

## Per-Rotation Messages

Each water rotation sends its **own separate SMS** with its name:

| Rotation Name | SMS Message (Fast2SMS) | CircuitDigest Template 105 |
|---|---|---|
| கிணத்து சர்வீஸ் தண்ணீர் முறை | இன்று இரவு நமது கிணத்து சர்வீஸ் தண்ணீர் முறை | Your கிணத்து சர்வீஸ் தண்ணீர் முறை is currently at 05:30 PM. |
| ரெகுலர் தண்ணீர் முறை | இன்று இரவு நமது ரெகுலர் தண்ணீர் முறை | Your ரெகுலர் தண்ணீர் முறை is currently at 05:30 PM. |

If 2 rotations are due on the same day: **6 SMS total** (2 rotations × 3 recipients).

> **Tip**: To get Tamil SMS messages, save your rotation names in Tamil script in the app.
> For example, enter "கிணத்து சர்வீஸ் தண்ணீர் முறை" instead of "Kinaththu Service Thanneer Murai".

## Provider: CircuitDigest Cloud

- **Free tier**: 15 SMS/day, 100 SMS/month
- **Our usage**: ~6 SMS/week, ~26 SMS/month (well within limits)
- **Template-based**: Pre-approved message templates only
- **OTP verification**: Each recipient phone must be verified
- **Website**: https://www.circuitdigest.cloud/sms/

## Setup Guide

### Step 1: Create CircuitDigest Account

1. Go to https://www.circuitdigest.cloud/
2. Sign up for a free account
3. Verify your email

### Step 2: Get API Key

1. Go to Dashboard → API Keys
2. Generate a new API key
3. Copy it (you'll need it in Step 5)

### Step 3: Verify Recipient Phone Numbers

Each of the 3 family members must verify their phone via OTP:

1. Go to Dashboard → Phone Numbers (or Verified Numbers)
2. Add each phone number:
   - Your number
   - Father's number
   - Mother's number
3. Each person will receive an OTP → enter it to verify
4. All 3 numbers must show "Verified" status

### Step 4: Confirm Template Availability

1. Go to Dashboard → SMS Templates
2. Look for Template ID **105** (Periodic Reminder)
3. Verify the template renders correctly:
   > "Your Thanneer Murai is currently at 05:30 PM."
4. If Template 105 is unavailable, check for similar reminder templates
5. Note the available template ID for Step 5

### Step 5: Configure Worker Secrets

Run these commands from the `cloudflare-worker/` directory:

```bash
# CircuitDigest API key
npx wrangler secret put CIRCUITDIGEST_API_KEY
# → Paste your API key when prompted

# Your phone number (E.164 format: +91XXXXXXXXXX)
npx wrangler secret put SMS_RECIPIENT_SELF
# → Enter: +919876543210 (replace with your number)

# Father's phone number
npx wrangler secret put SMS_RECIPIENT_FATHER
# → Enter: +919876543211 (replace with father's number)

# Mother's phone number
npx wrangler secret put SMS_RECIPIENT_MOTHER
# → Enter: +919876543212 (replace with mother's number)
```

### Step 6: Dry-Run Test

First, test with dry-run mode (default — no actual SMS sent):

```bash
# Deploy with SMS_ENABLED=true but SMS_DRY_RUN=true (default)
# Edit wrangler.toml:
#   SMS_ENABLED = "true"
#   SMS_DRY_RUN = "true"

npx wrangler deploy
```

Check the status endpoint:

```bash
curl -H "Authorization: Bearer YOUR_API_KEY" \
  https://water-reminder-push.apvijaycivil.workers.dev/sms-status
```

Trigger a manual remind to test the full flow:

```bash
curl -H "Authorization: Bearer YOUR_CRON_SECRET" \
  https://water-reminder-push.apvijaycivil.workers.dev/remind
```

The response will include an `sms` field showing dry-run results for all 3 recipients.

### Step 7: Live SMS Test

**Only after dry-run succeeds for all 3 recipients:**

```bash
# Edit wrangler.toml:
#   SMS_DRY_RUN = "false"

npx wrangler deploy
```

Trigger a manual remind:

```bash
curl -H "Authorization: Bearer YOUR_CRON_SECRET" \
  https://water-reminder-push.apvijaycivil.workers.dev/remind
```

Verify:
- [ ] You received the SMS on your phone
- [ ] Father received the SMS
- [ ] Mother received the SMS (keypad phone)
- [ ] Message content is correct: "Your Thanneer Murai is currently at 05:30 PM."
- [ ] No duplicate SMS on repeated curl calls (idempotency works)

### Step 8: Production Activation

Once live test passes:

The system is now active. The existing cron trigger (every 3 hours) automatically sends SMS at 05:30 PM IST on eligible Thanneer Murai dates.

## Configuration Reference

### Environment Variables (wrangler.toml `[vars]`)

| Variable | Default | Description |
|----------|---------|-------------|
| `SMS_ENABLED` | `"false"` | Master switch. `"true"` to enable SMS |
| `SMS_DRY_RUN` | `"true"` | `"true"` = validate everything, don't contact provider |
| `SMS_PROVIDER` | `"circuitdigest"` | Provider: `"circuitdigest"`, `"fast2sms"`, or `"mock"` |
| `SMS_REMINDER_TIME` | `"17:30"` | SMS send time in IST (HH:MM) |
| `CIRCUITDIGEST_TEMPLATE_ID` | `"105"` | CircuitDigest template ID |

### Worker Secrets (via `npx wrangler secret put`)

| Secret | Format | Description |
|--------|--------|-------------|
| `CIRCUITDIGEST_API_KEY` | String | CircuitDigest Cloud API key |
| `FAST2SMS_API_KEY` | String | Fast2SMS API key (backup provider) |
| `SMS_RECIPIENT_SELF` | `+91XXXXXXXXXX` | Your verified phone number |
| `SMS_RECIPIENT_FATHER` | `+91XXXXXXXXXX` | Father's verified phone number |
| `SMS_RECIPIENT_MOTHER` | `+91XXXXXXXXXX` | Mother's verified phone number |

## Emergency Disable

To immediately stop all SMS sending:

```bash
cd cloudflare-worker

# Option 1: Edit wrangler.toml
# Change: SMS_ENABLED = "false"
npx wrangler deploy

# Option 2: Override via secret (faster, no code change)
npx wrangler secret put SMS_ENABLED
# → Enter: false
```

Push notifications continue working independently.

## Quota & Limits

### Application-Level Safety Limits

| Limit | Value | Purpose |
|-------|-------|---------|
| Per event | 3 SMS | One per recipient per rotation |
| Per day | 9 SMS | Up to 3 rotations × 3 recipients |
| Per week | 18 SMS | ~3 rotation days per week × 2 rotations |
| Per month | 60 SMS | Safety ceiling (within provider's 100) |

### Provider Free-Tier Limits

| Limit | Value |
|-------|-------|
| Per day | 15 SMS |
| Per month | 100 SMS |

### Expected Usage

| Metric | Estimate |
|--------|----------|
| Rotations/week | ~2 per rotation type |
| SMS per rotation event | 3 (one per family member) |
| SMS/week (1 rotation type) | ~6 |
| SMS/week (2 rotation types) | ~12 |
| SMS/month (2 rotation types) | ~52 |
| Free tier remaining | 48 SMS/month headroom |

## API Key Rotation

If you need to rotate the CircuitDigest API key:

```bash
# 1. Generate new key on CircuitDigest Dashboard
# 2. Update the Worker secret
npx wrangler secret put CIRCUITDIGEST_API_KEY
# → Paste the new key

# No redeployment needed — secret update takes effect immediately
```

## Recipient Changes

To add, remove, or change a phone number:

```bash
# Update the secret
npx wrangler secret put SMS_RECIPIENT_FATHER
# → Enter the new number in +91XXXXXXXXXX format

# IMPORTANT: The new number must be OTP-verified on CircuitDigest first!
```

To remove a recipient entirely:

```bash
npx wrangler secret delete SMS_RECIPIENT_FATHER
```

## Troubleshooting

### SMS not being sent

1. Check SMS is enabled:
   ```bash
   curl -H "Authorization: Bearer YOUR_API_KEY" \
     https://water-reminder-push.apvijaycivil.workers.dev/sms-status
   ```
   - Verify `smsEnabled: true` and `dryRun: false`

2. Check quota hasn't been exhausted:
   - Look at the `quota` field in the response

3. Check for today's deliveries:
   - Look at the `todayDeliveries` field

4. Check Worker logs:
   ```bash
   cd cloudflare-worker && npx wrangler tail
   ```

### Duplicate SMS

The system has multiple layers of duplicate prevention:
1. **Idempotency keys**: `thanneer-murai:{date}:{rotationId}:{recipientId}` in KV
2. **Quota counters**: Application-level daily/weekly/monthly limits
3. **Time window**: Only sends within 60-minute grace period of reminder time

If you receive duplicates, check if:
- The rotation was due on multiple dates (cycle calculation)
- KV state was manually deleted

### Template error from provider

If CircuitDigest rejects the template:
1. Verify Template ID 105 is still active on your account
2. Check variable lengths (var1, var2 each max 30 chars)
3. Try with `SMS_DRY_RUN = "true"` to see the validation output

## Rollback

To completely remove SMS integration:

1. Set `SMS_ENABLED = "false"` in wrangler.toml
2. Delete secrets:
   ```bash
   npx wrangler secret delete CIRCUITDIGEST_API_KEY
   npx wrangler secret delete SMS_RECIPIENT_SELF
   npx wrangler secret delete SMS_RECIPIENT_FATHER
   npx wrangler secret delete SMS_RECIPIENT_MOTHER
   ```
3. Redeploy: `npx wrangler deploy`

The SMS code remains in the bundle but is completely inert when disabled. Push notifications and all existing functionality are unaffected.

## Security Notes

- **SMS is not end-to-end encrypted**. The message content ("Thanneer Murai at 05:30 PM") is visible to the carrier and CircuitDigest.
- API keys and phone numbers are stored as **Cloudflare Worker Secrets** (encrypted at rest, never logged).
- No SMS credentials are exposed to the frontend JavaScript.
- No public endpoint exists to trigger SMS sending.
- Phone numbers are **masked** in all logs (`+91****3210`).
- The provider adapter enforces **HTTPS only** and **rejects redirects**.

## Backup Provider: Fast2SMS

If CircuitDigest is unavailable, Fast2SMS is implemented as a backup:

- **Free credits**: ₹50 signup bonus (~200 SMS)
- **After credits**: ₹0.25/SMS (not free forever)
- **No DLT/Template needed**: Uses "Quick SMS" route
- **Website**: https://www.fast2sms.com/

To switch:
1. Sign up at Fast2SMS, get API key from Dashboard
2. `npx wrangler secret put FAST2SMS_API_KEY`
3. Change `SMS_PROVIDER = "fast2sms"` in wrangler.toml
4. `npx wrangler deploy`

## Cost

| Item | Cost |
|------|------|
| CircuitDigest SMS (free tier) | ₹0 |
| Cloudflare Workers (free tier) | ₹0 |
| Firebase Hosting (existing) | ₹0 |
| **Total additional cost** | **₹0/month** |

## Files

| File | Purpose |
|------|---------|
| `cloudflare-worker/sms-provider.js` | CircuitDigest API adapter + mock provider |
| `cloudflare-worker/sms-service.js` | SMS orchestration, dedup, quota enforcement |
| `cloudflare-worker/worker.js` | Integration point (handleSmsReminder + /sms-status) |
| `cloudflare-worker/wrangler.toml` | SMS feature flags + security settings |
| `cloudflare-worker/sms-provider.test.js` | Provider adapter tests (27 tests) |
| `cloudflare-worker/sms-service.test.js` | Service integration tests (31 tests) |
| `cloudflare-worker/SMS-SETUP.md` | This document |
