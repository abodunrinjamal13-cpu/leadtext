import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

type WorkerRecipient = Record<string, unknown>;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
  "authorization, apikey, content-type, x-client-info, x-worker-api-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (data: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const emailIsValid = (value: string) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return json({ success: false, error: "Method not allowed." }, 405);
  }

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY");
    const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const WORKER_API_SECRET = Deno.env.get("WORKER_API_SECRET");

    if (
      !SUPABASE_URL ||
      !SUPABASE_ANON_KEY ||
      !SERVICE_ROLE_KEY ||
      !WORKER_API_SECRET
    ) {
      throw new Error("Email service configuration is incomplete.");
    }

    const body = await req.json();
    const action = body.action;

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    });

    // --------------------------------------------------
    // PROTECTED WORKER AUTHENTICATION
    // --------------------------------------------------

    const workerActions = [
  "worker_campaigns",
  "worker_claim",
  "worker_result",
  "worker_imap_accounts",
  "worker_update_imap_cursor",
];

    const isWorkerAction = workerActions.includes(action);

    if (isWorkerAction) {
      const suppliedSecret = req.headers.get("x-worker-api-secret");

      if (!suppliedSecret || suppliedSecret !== WORKER_API_SECRET) {
        return json({ success: false, error: "Unauthorized worker." }, 401);
      }

            // --------------------------------------------------
      // GET CONNECTED MAILBOXES FOR IMAP POLLING
      // --------------------------------------------------

      if (action === "worker_imap_accounts") {
        const { data, error } = await admin
          .from("email_accounts")
          .select(
            "id,email,imap_host,imap_port,imap_secure,imap_username,credentials_encrypted,last_synced_uid,imap_uid_validity",
          )
          .eq("connection_status", "connected")
          .not("imap_host", "is", null)
          .not("imap_username", "is", null)
          .not("credentials_encrypted", "is", null)
          .order("created_at", { ascending: true });

        if (error) throw error;

        return json({
          success: true,
          accounts: data || [],
        });
      }

      // --------------------------------------------------
      // UPDATE IMAP SYNC CURSOR SAFELY
      // --------------------------------------------------

      if (action === "worker_update_imap_cursor") {
        const mailboxId = String(body.mailbox_id || "");

        const expectedUid = body.expected_last_synced_uid == null
          ? null
          : Number(body.expected_last_synced_uid);

        const expectedValidity = body.expected_uid_validity == null
          ? null
          : Number(body.expected_uid_validity);

        const newUid = Number(body.last_synced_uid);
        const newValidity = Number(body.imap_uid_validity);

        if (
          !mailboxId ||
          !Number.isSafeInteger(newUid) ||
          newUid < 0 ||
          !Number.isSafeInteger(newValidity) ||
          newValidity < 1 ||
          (expectedUid !== null &&
            (!Number.isSafeInteger(expectedUid) || expectedUid < 0)) ||
          (expectedValidity !== null &&
            (!Number.isSafeInteger(expectedValidity) ||
              expectedValidity < 1))
        ) {
          return json({
            success: false,
            error: "Invalid mailbox cursor data.",
          }, 400);
        }

        const { data: account, error: accountError } = await admin
          .from("email_accounts")
          .select("id,last_synced_uid,imap_uid_validity")
          .eq("id", mailboxId)
          .eq("connection_status", "connected")
          .maybeSingle();

        if (accountError) throw accountError;

        if (!account) {
          return json({
            success: false,
            error: "Connected mailbox not found.",
          }, 404);
        }

        const currentUid = account.last_synced_uid == null
          ? null
          : Number(account.last_synced_uid);

        const currentValidity = account.imap_uid_validity == null
          ? null
          : Number(account.imap_uid_validity);

        if (
          currentUid !== expectedUid ||
          currentValidity !== expectedValidity
        ) {
          return json({
            success: false,
            error: "Mailbox cursor changed. Refresh before updating.",
          }, 409);
        }

        // Within the same UIDVALIDITY, cursors may only move forward.
        if (
          currentValidity === newValidity &&
          currentUid !== null &&
          newUid < currentUid
        ) {
          return json({
            success: false,
            error: "IMAP cursor cannot move backwards.",
          }, 400);
        }

        let updateQuery = admin
          .from("email_accounts")
          .update({
            last_synced_uid: newUid,
            imap_uid_validity: newValidity,
            last_sync_at: new Date().toISOString(),
            last_error: body.last_error == null
              ? null
              : String(body.last_error).slice(0, 1000),
          })
          .eq("id", mailboxId)
          .eq("connection_status", "connected");

        updateQuery = expectedUid === null
          ? updateQuery.is("last_synced_uid", null)
          : updateQuery.eq("last_synced_uid", expectedUid);

        updateQuery = expectedValidity === null
          ? updateQuery.is("imap_uid_validity", null)
          : updateQuery.eq("imap_uid_validity", expectedValidity);

        const { data: updated, error: updateError } = await updateQuery
          .select("id,last_synced_uid,imap_uid_validity,last_sync_at")
          .maybeSingle();

        if (updateError) throw updateError;

        if (!updated) {
          return json({
            success: false,
            error: "Mailbox cursor changed during update. Retry safely.",
          }, 409);
        }

        return json({
          success: true,
          mailbox: updated,
        });
      }

      // --------------------------------------------------
      // GET CAMPAIGNS WAITING FOR WORKER PROCESSING
      // --------------------------------------------------

      if (action === "worker_campaigns") {
        const { data, error } = await admin
          .from("campaigns")
          .select("id,subject,message,sender_name,recipients_count")
          .eq("channel", "email")
          .eq("status", "sending")
          .order("created_at", { ascending: true })
          .limit(50);

        if (error) throw error;

        return json({
          success: true,
          campaigns: data || [],
        });
      }

      // --------------------------------------------------
      // CLAIM RECIPIENTS, RESERVE QUOTA AND LOAD SMTP ACCOUNTS
      // --------------------------------------------------

      if (action === "worker_claim") {
        const campaignId = String(body.campaign_id || "");
        const batchSize = Math.min(
          Math.max(Number(body.batch_size) || 20, 1),
          100,
        );

        if (!campaignId) {
          return json({ success: false, error: "Campaign ID required." }, 400);
        }

        const { data: campaign, error: campaignError } = await admin
          .from("campaigns")
          .select("id,subject,message,sender_name")
          .eq("id", campaignId)
          .eq("channel", "email")
          .eq("status", "sending")
          .maybeSingle();

        if (campaignError) throw campaignError;

        if (!campaign) {
          return json({ success: true, recipients: [] });
        }

        const { data: claimed, error: claimError } = await admin.rpc(
          "claim_campaign_recipients",
          {
            p_campaign_id: campaignId,
            p_batch_size: batchSize,
          },
        );

        if (claimError) throw claimError;

        const recipients: WorkerRecipient[] = Array.isArray(claimed)
          ? claimed as WorkerRecipient[]
          : [];

        if (recipients.length === 0) {
          return json({ success: true, recipients: [] });
        }

        const accountIds: string[] = Array.from(
          new Set<string>(
            recipients
              .map((item) =>
                typeof item.email_account_id === "string"
                  ? item.email_account_id
                  : ""
              )
              .filter((id) => id.length > 0),
          ),
        );

        const { data: accounts, error: accountsError } = accountIds.length
          ? await admin
              .from("email_accounts")
              .select(
                "id,email,display_name,smtp_host,smtp_port,credentials_encrypted,connection_status",
              )
              .in("id", accountIds)
          : { data: [], error: null };

        if (accountsError) throw accountsError;

        const accountMap = new Map<string, Record<string, unknown>>(
          (accounts || []).map((account: Record<string, unknown>) => [
            String(account.id),
            account,
          ]),
        );

        const readyRecipients: WorkerRecipient[] = [];

        for (const recipient of recipients) {
          const recipientId = String(recipient.id || "");
          const userId = String(recipient.user_id || "");
          const accountId = String(recipient.email_account_id || "");
          const attemptCount = Number(recipient.attempt_count) || 1;
          const account = accountMap.get(accountId);

          if (!recipientId || !userId || !accountId || !account) {
            if (recipientId) {
              const { error } = await admin
                .from("campaign_recipients")
                .update({
                  status: "failed",
                  error_code: "mailbox_unavailable",
                  error_message: "No valid mailbox is assigned to this recipient.",
                  processing_started_at: null,
                  last_attempt_at: new Date().toISOString(),
                })
                .eq("id", recipientId)
                .eq("status", "processing");

              if (error) throw error;
            }
            continue;
          }

          const idempotencyKey =
            `campaign:${recipientId}:attempt:${attemptCount}`;

          const { data: reservationData, error: reservationError } =
            await admin.rpc("reserve_email_send", {
              p_user_id: userId,
              p_email_account_id: accountId,
              p_idempotency_key: idempotencyKey,
              p_campaign_recipient_id: recipientId,
            });

          if (reservationError) throw reservationError;

          const reservation = reservationData as
            | Record<string, unknown>
            | null;

          if (
            reservation?.ok === true &&
            reservation.status === "reserved" &&
            reservation.duplicate_request === false &&
            typeof reservation.reservation_id === "string"
          ) {
            readyRecipients.push({
              ...recipient,
              reservation_id: reservation.reservation_id,
              account,
            });
            continue;
          }

          const reservationMessage = String(
            reservation?.error || "Email quota reservation failed.",
          );

          if (
            reservation?.ok === false &&
            reservationMessage === "Daily mailbox limit reached"
          ) {
            const retryAt = new Date(
              Date.now() + 24 * 60 * 60 * 1000,
            ).toISOString();

            const { error } = await admin
              .from("campaign_recipients")
              .update({
                status: "queued",
                next_attempt_at: retryAt,
                processing_started_at: null,
                error_code: "daily_mailbox_limit",
                error_message: reservationMessage,
              })
              .eq("id", recipientId)
              .eq("status", "processing");

            if (error) throw error;
            continue;
          }

          if (
            reservation?.ok === true &&
            reservation.duplicate_request === true &&
            typeof reservation.reservation_id === "string"
          ) {
            if (reservation.status === "reserved") {
              const { error } = await admin.rpc("finalize_email_send", {
                p_reservation_id: reservation.reservation_id,
                p_outcome: "uncertain",
                p_error_message:
                  "Duplicate reservation detected. Automatic resend prevented.",
              });

              if (error) throw error;
            }

            const { error } = await admin
              .from("campaign_recipients")
              .update({
                status: "uncertain",
                processing_started_at: null,
                error_code: "duplicate_reservation",
                error_message:
                  "Previous delivery attempt could not be confirmed. Manual review required.",
                last_attempt_at: new Date().toISOString(),
              })
              .eq("id", recipientId)
              .eq("status", "processing");

            if (error) throw error;
            continue;
          }

          const { error } = await admin
            .from("campaign_recipients")
            .update({
              status: "failed",
              error_code: "mailbox_reservation_failed",
              error_message: reservationMessage,
              processing_started_at: null,
              last_attempt_at: new Date().toISOString(),
            })
            .eq("id", recipientId)
            .eq("status", "processing");

          if (error) throw error;
        }

        return json({
          success: true,
          campaign,
          recipients: readyRecipients,
        });
      }

      // --------------------------------------------------
      // REPORT A RECIPIENT SEND RESULT AND FINALIZE QUOTA
      // --------------------------------------------------

      if (action === "worker_result") {
        const recipientId = String(body.recipient_id || "");
        const reservationId = String(body.reservation_id || "");
        const succeeded = body.success === true;
        const errorMessage = String(body.error || "").slice(0, 1000);

        const providerMessageId = body.provider_message_id
          ? String(body.provider_message_id).slice(0, 500)
          : null;

        const deliveryOutcome = succeeded
          ? "sent"
          : body.delivery_outcome === "uncertain"
          ? "uncertain"
          : "released";

        if (!recipientId || !reservationId) {
          return json({
            success: false,
            error: "Recipient ID and reservation ID are required.",
          }, 400);
        }

        const { data: recipient, error: recipientError } = await admin
          .from("campaign_recipients")
          .select(
            "id,campaign_id,user_id,destination,email_account_id,status",
          )
          .eq("id", recipientId)
          .eq("status", "processing")
          .maybeSingle();

        if (recipientError) throw recipientError;

        if (!recipient) {
          return json({
            success: true,
            already_processed: true,
          });
        }

        // Finalize the quota reservation before updating recipient status.
        const { data: finalizationData, error: finalizationError } =
          await admin.rpc("finalize_email_send", {
            p_reservation_id: reservationId,
            p_outcome: deliveryOutcome,
            p_error_message: succeeded ? null : errorMessage,
          });

        if (finalizationError) throw finalizationError;

        const finalization = finalizationData as
          | Record<string, unknown>
          | null;

        if (finalization?.ok !== true) {
          throw new Error(
            String(finalization?.error || "Email quota finalization failed."),
          );
        }

        const now = new Date().toISOString();

        const newStatus = succeeded
          ? "sent"
          : deliveryOutcome === "uncertain"
          ? "uncertain"
          : "failed";

        const { data: updated, error: updateError } = await admin
          .from("campaign_recipients")
          .update({
            status: newStatus,
            sent_at: succeeded ? now : null,
            provider_message_id: providerMessageId,
            error_message: succeeded ? null : errorMessage,
            error_code: succeeded
              ? null
              : deliveryOutcome === "uncertain"
              ? "smtp_delivery_uncertain"
              : "smtp_send_failed",
            processing_started_at: null,
            last_attempt_at: now,
          })
          .eq("id", recipientId)
          .eq("status", "processing")
          .select("id")
          .maybeSingle();

        if (updateError) throw updateError;

        if (!updated) {
          return json({
            success: true,
            already_processed: true,
          });
        }

        const { data: campaign, error: campaignError } = await admin
          .from("campaigns")
          .select("id,subject")
          .eq("id", recipient.campaign_id)
          .maybeSingle();

        if (campaignError) throw campaignError;

        const { error: logError } = await admin
          .from("email_logs")
          .insert({
            user_id: recipient.user_id,
            campaign_id: recipient.campaign_id,
            recipient_email: recipient.destination,
            subject: campaign?.subject || null,
            status: succeeded ? "sent" : "failed",
            provider: "smtp_imap",
            email_account_id: recipient.email_account_id,
            sent_at: succeeded ? now : null,
            created_at: now,
            event_data: {
              source: "worker",
              error: succeeded ? null : errorMessage,
              provider_message_id: providerMessageId,
              delivery_outcome: deliveryOutcome,
            },
            error_code: succeeded
              ? null
              : deliveryOutcome === "uncertain"
              ? "smtp_delivery_uncertain"
              : "smtp_send_failed",
            error_message: succeeded ? null : errorMessage,
          });

        if (logError) {
          console.error("Email log insert failed:", logError);
        }

        // Recalculate campaign counters.
        const { data: allRecipients, error: countError } = await admin
          .from("campaign_recipients")
          .select("status")
          .eq("campaign_id", recipient.campaign_id);

        if (countError) throw countError;

        const statuses = (allRecipients || []).map(
          (item: { status: string }) => item.status,
        );

        const sentCount = statuses.filter((status: string) =>
          ["sent", "delivered", "opened", "replied"].includes(status)
        ).length;

        const deliveredCount = statuses.filter((status: string) =>
          ["delivered", "opened", "replied"].includes(status)
        ).length;

        // Uncertain sends require manual review and are not retried.
        const failedCount = statuses.filter((status: string) =>
          ["failed", "bounced", "uncertain"].includes(status)
        ).length;

        const stillPending = statuses.some((status: string) =>
          ["queued", "pending", "processing"].includes(status)
        );

        const campaignStatus = stillPending
          ? "sending"
          : failedCount === 0
          ? "sent"
          : sentCount === 0
          ? "failed"
          : "partially_failed";

        const { error: campaignUpdateError } = await admin
          .from("campaigns")
          .update({
            sent_count: sentCount,
            delivered_count: deliveredCount,
            failed_count: failedCount,
            status: campaignStatus,
          })
          .eq("id", recipient.campaign_id);

        if (campaignUpdateError) throw campaignUpdateError;

        return json({
          success: true,
          status: newStatus,
          campaign_status: campaignStatus,
        });
      }
    }

    // --------------------------------------------------
    // NORMAL USER AUTHENTICATION
    // --------------------------------------------------

    const authorization = req.headers.get("Authorization");

    if (!authorization) {
      return json({ success: false, error: "Authentication required." }, 401);
    }

    const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false },
    });

    const {
      data: { user },
      error: authError,
    } = await authClient.auth.getUser();

    if (authError || !user) {
      return json({
        success: false,
        error: "Invalid or expired session.",
      }, 401);
    }

    // --------------------------------------------------
    // SEND ONE EMAIL THROUGH CONNECTED SMTP MAILBOX
    // --------------------------------------------------

    if (action === "send_one") {
      const accountId = String(body.email_account_id || "");
      const to = String(body.to || "").trim().toLowerCase();
      const subject = String(body.subject || "").trim();
      const message = String(body.message || "");

      if (
        !accountId ||
        !emailIsValid(to) ||
        !subject ||
        !message.trim()
      ) {
        return json({
          success: false,
          error: "Recipient, subject and message are required.",
        }, 400);
      }

      const { data: account, error: accountError } = await admin
        .from("email_accounts")
        .select("*")
        .eq("id", accountId)
        .eq("user_id", user.id)
        .eq("connection_status", "connected")
        .maybeSingle();

      if (accountError || !account) {
        return json({
          success: false,
          error: "Connected SMTP mailbox not found.",
        }, 404);
      }

      const requestId = String(body.request_id || crypto.randomUUID());
      const idempotencyKey = `send_one:${user.id}:${requestId}`;

      const { data: reservationData, error: reservationError } =
        await admin.rpc("reserve_email_send", {
          p_user_id: user.id,
          p_email_account_id: account.id,
          p_idempotency_key: idempotencyKey,
          p_campaign_recipient_id: null,
        });

      if (reservationError) throw reservationError;

      const reservation = reservationData as
        | Record<string, unknown>
        | null;

      if (
        reservation?.ok === false &&
        reservation.error === "Daily mailbox limit reached"
      ) {
        return json({
          success: false,
          error: "Daily mailbox limit reached.",
        }, 429);
      }

      if (
        reservation?.ok === true &&
        reservation.duplicate_request === true &&
        typeof reservation.reservation_id === "string"
      ) {
        if (reservation.status === "sent") {
          return json({
            success: true,
            sent: true,
            already_processed: true,
          });
        }

        if (reservation.status === "reserved") {
          const { error } = await admin.rpc("finalize_email_send", {
            p_reservation_id: reservation.reservation_id,
            p_outcome: "uncertain",
            p_error_message:
              "Duplicate request detected. Automatic resend prevented.",
          });

          if (error) throw error;
        }

        return json({
          success: false,
          error:
            "This request was already processed or its delivery is uncertain. It was not sent again.",
        }, 409);
      }

      if (
        reservation?.ok !== true ||
        reservation.status !== "reserved" ||
        typeof reservation.reservation_id !== "string"
      ) {
        return json({
          success: false,
          error: String(
            reservation?.error || "Email quota reservation failed.",
          ),
        }, 500);
      }

      const reservationId = reservation.reservation_id;

      let result: Record<string, unknown>;
      let deliveryOutcome: "sent" | "released" | "uncertain";
      let responseStatus = 502;

      try {
        const response = await fetch(
          "https://icy-meadow-905e.abodunrinjamal13.workers.dev/api/mailbox/send",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-worker-api-secret": WORKER_API_SECRET,
            },
            body: JSON.stringify({
              smtp_host: account.smtp_host,
              smtp_port: account.smtp_port,
              credentials_encrypted: account.credentials_encrypted,
              from: account.display_name
                ? `${account.display_name} <${account.email}>`
                : account.email,
              to,
              subject,
              text: message,
            }),
          },
        );

        result = await response.json().catch(() => ({}));

        if (response.ok && result.success === true) {
          deliveryOutcome = "sent";
          responseStatus = 200;
        } else {
          const reportedOutcome = result.delivery_outcome;

          deliveryOutcome =
            reportedOutcome === "released" ||
            reportedOutcome === "uncertain"
              ? reportedOutcome
              : "uncertain";
        }
      } catch (error) {
        result = {
          error: error instanceof Error
            ? error.message
            : "SMTP request failed.",
        };

        // The Worker may have received the request before the
        // connection failed, so delivery cannot safely be retried.
        deliveryOutcome = "uncertain";
      }

      const errorMessage =
        deliveryOutcome === "sent"
          ? null
          : String(result.error || "Email delivery could not be confirmed.");

      const { data: finalizationData, error: finalizationError } =
        await admin.rpc("finalize_email_send", {
          p_reservation_id: reservationId,
          p_outcome: deliveryOutcome,
          p_error_message: errorMessage,
        });

      if (finalizationError) throw finalizationError;

      const finalization = finalizationData as
        | Record<string, unknown>
        | null;

      if (finalization?.ok !== true) {
        throw new Error(
          String(finalization?.error || "Email quota finalization failed."),
        );
      }

      const now = new Date().toISOString();

      const { error: logError } = await admin.from("email_logs").insert({
        user_id: user.id,
        recipient_email: to,
        subject,
        status: deliveryOutcome === "sent" ? "sent" : "failed",
        provider: "smtp_imap",
        email_account_id: account.id,
        sent_at: deliveryOutcome === "sent" ? now : null,
        created_at: now,
        event_data: {
          source: "send_one",
          delivery_outcome: deliveryOutcome,
          reservation_id: reservationId,
          request_id: requestId,
          error: errorMessage,
        },
      });

      if (logError) {
        console.error("Email log insert failed:", logError);
      }

      if (deliveryOutcome !== "sent") {
        return json({
          success: false,
          sent: false,
          delivery_outcome: deliveryOutcome,
          error: errorMessage,
        }, responseStatus);
      }

      return json({ success: true, sent: true });
    }
    // --------------------------------------------------
    // CREATE AN SMTP EMAIL CAMPAIGN QUEUE
    // --------------------------------------------------

    if (action === "create_campaign") {
      const campaignId = String(body.campaign_id || "");
      const subject = String(body.subject || "").trim();
      const message = String(body.message || "");

      const rawAddresses: unknown[] = Array.isArray(body.addresses)
        ? body.addresses
        : [];

      const addresses: string[] = [
        ...new Set(
          rawAddresses
            .map((address) => String(address).trim().toLowerCase())
            .filter((address) => emailIsValid(address)),
        ),
      ];

      const rawAccountIds: unknown[] = Array.isArray(body.email_account_ids)
        ? body.email_account_ids
        : [];

      const accountIds: string[] = Array.from(
        new Set<string>(
          rawAccountIds
            .filter(
              (id): id is string =>
                typeof id === "string" && id.trim().length > 0,
            )
            .map((id) => id.trim()),
        ),
      );

      if (
        !campaignId ||
        !subject ||
        !message.trim() ||
        !addresses.length ||
        !accountIds.length
      ) {
        return json({
          success: false,
          error:
            "Campaign, subject, recipients and at least one mailbox are required.",
        }, 400);
      }

      if (addresses.length > 5000) {
        return json({
          success: false,
          error: "A campaign cannot exceed 5,000 recipients.",
        }, 400);
      }

      const { data: campaign, error: campaignError } = await admin
        .from("campaigns")
        .select("id,user_id,channel,status")
        .eq("id", campaignId)
        .eq("user_id", user.id)
        .maybeSingle();

      if (
        campaignError ||
        !campaign ||
        campaign.channel !== "email"
      ) {
        return json({
          success: false,
          error: "Email campaign not found.",
        }, 404);
      }

      if (!["draft", "queued", "sending"].includes(campaign.status)) {
        return json({
          success: false,
          error: "This campaign cannot be started.",
        }, 409);
      }

      const { data: accounts, error: accountsError } = await admin
        .from("email_accounts")
        .select("id,email,display_name,connection_status,provider")
        .eq("user_id", user.id)
        .eq("connection_status", "connected")
        .in("id", accountIds);

      if (
        accountsError ||
        !accounts ||
        accounts.length !== accountIds.length
      ) {
        return json({
          success: false,
          error: "One or more selected SMTP mailboxes are unavailable.",
        }, 400);
      }

      const { data: existing, error: existingError } = await admin
        .from("campaign_recipients")
        .select("id")
        .eq("campaign_id", campaignId)
        .eq("user_id", user.id)
        .limit(1);

      if (existingError) throw existingError;

      if (existing && existing.length > 0) {
        return json({
          success: true,
          queued: true,
          already_exists: true,
        });
      }

      const rows = addresses.map((destination, index) => {
        const account = accounts[index % accounts.length];

        return {
          campaign_id: campaignId,
          user_id: user.id,
          destination,
          status: "queued",
          email_account_id: account.id,
          email_provider: "smtp_imap",
          segments: 1,
        };
      });

      for (let i = 0; i < rows.length; i += 500) {
        const batch = rows.slice(i, i + 500);

        const { error } = await admin
          .from("campaign_recipients")
          .insert(batch);

        if (error) {
          throw new Error(`Could not queue recipients: ${error.message}`);
        }
      }

      const { error: updateError } = await admin
        .from("campaigns")
        .update({
          status: "sending",
          recipients_count: addresses.length,
          sender_name: String(body.from_name || ""),
          subject,
          message,
        })
        .eq("id", campaignId)
        .eq("user_id", user.id);

      if (updateError) throw updateError;

      return json({
        success: true,
        queued: true,
        recipients_count: addresses.length,
      });
    }

    return json({
      success: false,
      error: "Unsupported email action.",
    }, 400);
  } catch (error) {
    console.error("email-outreach error:", error);

    return json({
      success: false,
      error: error instanceof Error
        ? error.message
        : "Email operation failed.",
    }, 500);
  }
});