import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const DEFAULT_ADMIN_PIN_HASH =
  "cbfad02f9ed2a8d1e08d8f74f5303e9eb93637d47f82ab6f1c15871cf8dd0481";

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const expectedAdminHash = (
      Deno.env.get("ADMIN_PIN_HASH") ?? DEFAULT_ADMIN_PIN_HASH
    ).toLowerCase();

    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse({ error: "Missing Supabase server secrets" }, 500);
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey);
    const body = await req.json();
    const action = String(body?.action ?? "");

    if (action === "submit_manual_payment") {
      const txRef = String(body?.tx_ref ?? "").trim();
      const paymentMethod = String(body?.payment_method ?? "cbe").trim().toLowerCase();
      const amount = Number(body?.amount ?? 0);
      const kind = String(body?.kind ?? "listing").trim();
      const targetListingId = body?.target_listing_id ? String(body.target_listing_id) : null;
      const partyName = body?.party_name ? String(body.party_name).trim() : null;
      const partyPhone = body?.party_phone ? String(body.party_phone).trim() : null;
      const buyerPinHash = body?.buyer_pin_hash ? String(body.buyer_pin_hash).trim() : null;
      const payload = body?.payload ?? null;

      if (!txRef) {
        return jsonResponse({ error: "tx_ref is required" }, 400);
      }

      const { data, error } = await supabase
        .from("pending_payments")
        .insert({
          tx_ref: txRef,
          payment_method: paymentMethod,
          amount: Number.isFinite(amount) ? amount : 0,
          status: "pending",
          kind,
          target_listing_id: targetListingId,
          party_name: partyName,
          party_phone: partyPhone,
          buyer_pin_hash: buyerPinHash,
          payload,
        })
        .select()
        .single();

      if (error) {
        return jsonResponse({ error: error.message }, 400);
      }

      return jsonResponse({ ok: true, payment: data });
    }

    const adminPin = String(body?.admin_pin ?? "");
    const providedPinHash = String(body?.admin_pin_hash ?? "").toLowerCase();
    const computedHash = adminPin ? (await sha256Hex(adminPin)).toLowerCase() : providedPinHash;

    if (!computedHash || computedHash !== expectedAdminHash) {
      return jsonResponse({ error: "Unauthorized admin PIN" }, 401);
    }

    if (action === "admin_list_payments") {
      const statusFilter = String(body?.status ?? "pending");
      let query = supabase
        .from("pending_payments")
        .select("*")
        .order("created_at", { ascending: false });

      if (statusFilter !== "all") {
        query = query.eq("status", statusFilter);
      }

      const { data, error } = await query;
      if (error) {
        return jsonResponse({ error: error.message }, 400);
      }

      return jsonResponse({ ok: true, payments: data ?? [] });
    }

    if (action === "admin_approve_payment") {
      const paymentId = body?.payment_id;
      if (!paymentId) {
        return jsonResponse({ error: "payment_id is required" }, 400);
      }

      const { data: payment, error: fetchError } = await supabase
        .from("pending_payments")
        .select("*")
        .eq("id", paymentId)
        .single();

      if (fetchError || !payment) {
        return jsonResponse({ error: "Pending payment not found" }, 404);
      }

      if (payment.kind === "phone_unlock") {
        const listingId = String(payment.target_listing_id ?? "");
        const { data: listing, error: listingErr } = await supabase
          .from("listings")
          .select("seller_phone")
          .eq("id", listingId)
          .single();

        if (listingErr || !listing?.seller_phone) {
          return jsonResponse({ error: "Target listing phone not found" }, 404);
        }

        const { error: unlockErr } = await supabase.from("phone_unlocks").insert({
          listing_id: listingId,
          buyer_phone: payment.party_phone ?? "",
          pin_hash: payment.buyer_pin_hash ?? "",
          seller_phone: listing.seller_phone,
        });

        if (unlockErr) {
          return jsonResponse({ error: unlockErr.message }, 400);
        }
      } else {
        const payload = payment.payload ?? {};
        const { error: insertErr } = await supabase.from("listings").insert({
          category: payload.category ?? "ባጃጅ",
          role: payload.role ?? "",
          is_worker_listing: Boolean(payload.is_worker_listing),
          is_employer_job: Boolean(payload.is_employer_job),
          title: payload.title ?? payment.party_name ?? "ፖስት",
          location: payload.location ?? "",
          price: Number(payload.price ?? payment.amount ?? 0),
          negotiable: Boolean(payload.negotiable),
          urgent: Boolean(payload.urgent),
          details: payload.details ?? "",
          photos: Array.isArray(payload.photos) ? payload.photos : [],
          seller_phone: payload.seller_phone ?? payment.party_phone ?? "",
          created_by_admin: false,
        });

        if (insertErr) {
          return jsonResponse({ error: insertErr.message }, 400);
        }
      }

      const { error: updateErr } = await supabase
        .from("pending_payments")
        .update({ status: "approved" })
        .eq("id", paymentId);

      if (updateErr) {
        return jsonResponse({ error: updateErr.message }, 400);
      }

      return jsonResponse({ ok: true, status: "approved" });
    }

    if (action === "admin_reject_payment") {
      const paymentId = body?.payment_id;
      if (!paymentId) {
        return jsonResponse({ error: "payment_id is required" }, 400);
      }

      const { error: updateErr } = await supabase
        .from("pending_payments")
        .update({ status: "rejected" })
        .eq("id", paymentId);

      if (updateErr) {
        return jsonResponse({ error: updateErr.message }, 400);
      }

      return jsonResponse({ ok: true, status: "rejected" });
    }

    return jsonResponse({ error: "Unsupported action" }, 400);
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : "Unexpected error" },
      500
    );
  }
});
