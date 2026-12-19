import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-chapa-signature, chapa-signature",
};

async function verifyChapaSignature(rawBody: string, signature: string | null, secret: string | undefined): Promise<boolean> {
  if (!secret) return false;
  if (!signature) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const expectedHex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return signature.toLowerCase() === expectedHex.toLowerCase();
}

async function finalizeVerifiedSubmission(supabase: ReturnType<typeof createClient>, txRef: string) {
  const { data: sub } = await supabase
    .from("payment_submissions")
    .select("*")
    .eq("tx_ref", txRef)
    .maybeSingle();

  if (!sub) return { ok: false, error: "Submission not found" };
  if (sub.status === "verified") return { ok: true, already: true, submission_id: sub.id };

  await supabase
    .from("payment_submissions")
    .update({ status: "verified", verified_at: new Date().toISOString() })
    .eq("id", sub.id);

  let publishedListingId: string | null = null;

  if (sub.kind === "buyer_unlock" && sub.target_listing_id) {
    await supabase.from("phone_unlocks").upsert({
      listing_id: sub.target_listing_id,
      buyer_phone: sub.party_phone,
      submission_id: sub.id,
    });
  } else if (sub.kind === "seller" || sub.kind === "worker" || sub.kind === "employer") {
    const p = sub.payload || {};
    const { data: created, error } = await supabase
      .from("listings")
      .insert({
        category: sub.kind === "seller" ? (p.category || "ሌሎች") : "ሰራተኛና አሰሪ",
        title: p.title || `${sub.party_name} — ${p.role || ""}`,
        location: p.location || "",
        price: Number(p.price || p.max_salary || p.salary || 0),
        min_salary: p.min_salary ?? null,
        max_salary: p.max_salary ?? null,
        negotiable: Boolean(p.negotiable ?? true),
        urgent: Boolean(p.urgent ?? false),
        is_worker_listing: sub.kind === "worker",
        is_employer_job: sub.kind === "employer",
        role: p.role || null,
        details: p.details || "",
        photos: p.photos || [],
        phone: sub.party_phone,
        sold: false,
      })
      .select("id")
      .single();
    if (error) throw error;
    publishedListingId = created.id;
  }

  return { ok: true, submission_id: sub.id, published_listing_id: publishedListingId };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  const rawBody = await req.text();
  const chapaSig = req.headers.get("x-chapa-signature") || req.headers.get("chapa-signature");
  const webhookSecret = Deno.env.get("CHAPA_WEBHOOK_SECRET");
  const chapaSecretKey = Deno.env.get("CHAPA_SECRET_KEY");

  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(rawBody || "{}");
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "Invalid JSON" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // 1. Chapa Webhook Callback
  const eventName = String(body.event || "");
  const isWebhook = eventName.includes("charge") || (Boolean(body.tx_ref) && !body.action);

  if (isWebhook) {
    const sigValid = await verifyChapaSignature(rawBody, chapaSig, webhookSecret);
    if (!sigValid) {
      return new Response(JSON.stringify({ ok: false, error: "Invalid Chapa signature" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const txRef = String(body.tx_ref || (body.data as Record<string, unknown>)?.tx_ref || "");
    if (!txRef) {
      return new Response(JSON.stringify({ ok: false, error: "Missing tx_ref" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Server-side verification with Chapa API
    if (chapaSecretKey) {
      const verifyRes = await fetch(`https://api.chapa.co/v1/transaction/verify/${encodeURIComponent(txRef)}`, {
        headers: { Authorization: `Bearer ${chapaSecretKey}` },
      });
      const verifyJson = await verifyRes.json();
      const status = String(verifyJson?.data?.status || "").toLowerCase();
      if (verifyJson?.status !== "success" || status !== "success") {
        return new Response(JSON.stringify({ ok: false, error: "Chapa transaction not verified" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    const result = await finalizeVerifiedSubmission(supabase, txRef);
    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // 2. Get unlocked phones for buyer
  if (body.action === "get_unlocked_phones") {
    const buyerPhone = String(body.buyer_phone || "");
    const pinHash = String(body.pin_hash || "");

    const { data: subs } = await supabase
      .from("payment_submissions")
      .select("id, tx_ref, status, target_listing_id, pay_amount, created_at")
      .eq("party_phone", buyerPhone)
      .eq("buyer_pin_hash", pinHash)
      .eq("kind", "buyer_unlock");

    const { data: unlocks } = await supabase
      .from("phone_unlocks")
      .select("listing_id")
      .eq("buyer_phone", buyerPhone);

    const ids = (unlocks || []).map((u) => u.listing_id);
    const phones: Record<string, string> = {};
    if (ids.length) {
      const { data: rows } = await supabase.from("listings").select("id, phone").in("id", ids);
      for (const r of rows || []) phones[r.id] = r.phone;
    }

    return new Response(JSON.stringify({ ok: true, phones, submissions: subs || [] }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // 3. Initialize Chapa Checkout
  if (body.action === "init_payment") {
    if (!chapaSecretKey) {
      return new Response(JSON.stringify({ ok: false, error: "CHAPA_SECRET_KEY not set" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const kind = String(body.kind || "buyer_unlock");
    const partyName = String(body.party_name || "Customer");
    const partyPhone = String(body.party_phone || "");
    const buyerPinHash = body.buyer_pin_hash ? String(body.buyer_pin_hash) : null;
    const targetListingId = body.target_listing_id ? String(body.target_listing_id) : null;
    const payload = (body.payload as Record<string, unknown>) || {};
    const returnUrl = String(body.return_url || "");

    const { data: feesRow } = await supabase.from("app_settings").select("value").eq("key", "role_fees").single();
    const { data: phoneCfg } = await supabase.from("app_settings").select("value").eq("key", "phone_service").single();
    const fees = (feesRow?.value as Record<string, number>) || {};

    const amount =
      kind === "buyer_unlock"
        ? Number((phoneCfg?.value as Record<string, number>)?.amount || 100)
        : kind === "worker"
        ? Number(payload.urgent ? fees.urgentSale : fees.workerRegister || 150)
        : kind === "employer"
        ? Number(fees.hireWorker || 300)
        : Number(payload.urgent ? fees.urgentSale : fees.bajajSell || 500);

    const txRef = `dlw_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;

    const { error: insErr } = await supabase.from("payment_submissions").insert({
      tx_ref: txRef,
      kind,
      target_listing_id: targetListingId,
      party_name: partyName,
      party_phone: partyPhone,
      buyer_pin_hash: buyerPinHash,
      pay_method: "chapa",
      pay_amount: amount,
      payload,
      status: "pending",
    });
    if (insErr) throw insErr;

    const nameParts = partyName.trim().split(/\s+/);
    const firstName = nameParts[0] || "Customer";
    const lastName = nameParts.slice(1).join(" ") || "Delalaw";

    const chapaRes = await fetch("https://api.chapa.co/v1/transaction/initialize", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${chapaSecretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: String(amount),
        currency: "ETB",
        email: `${partyPhone.replace(/[^0-9]/g, "") || "user"}@delalaw.local`,
        first_name: firstName,
        last_name: lastName,
        phone_number: partyPhone,
        tx_ref: txRef,
        callback_url: `${Deno.env.get("SUPABASE_URL")}/functions/v1/chapa-handler`,
        return_url: returnUrl || undefined,
        customization: {
          title: "Delalaw Payment",
          description: `Service: ${kind}`,
        },
      }),
    });

    const chapaJson = await chapaRes.json();
    const checkoutUrl = chapaJson?.data?.checkout_url;
    if (!checkoutUrl) {
      return new Response(JSON.stringify({ ok: false, error: "Chapa init failed", details: chapaJson }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ ok: true, tx_ref: txRef, checkout_url: checkoutUrl }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  return new Response(JSON.stringify({ ok: false, error: "Unsupported action" }), {
    status: 400,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
});
