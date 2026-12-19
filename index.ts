import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

const DEFAULT_1212_HASH =
  "cbfad02f9ed2a8d1e08d8f74f5303e9eb93637d47f82ab6f1c15871cf8dd0481";

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function verifyAdminPin(pinHash: string | undefined, pin: string | undefined): Promise<boolean> {
  const expectedHash = (Deno.env.get("ADMIN_PIN_HASH") || DEFAULT_1212_HASH).toLowerCase();
  if (pinHash && pinHash.toLowerCase() === expectedHash) return true;
  if (pin && (await sha256Hex(pin)) === expectedHash) return true;
  return false;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );
    const body = await req.json();

    // 1. የተከፈቱ ስልኮችን ማምጣት (Login / Buyer Session)
    if (body.action === "get_unlocked_phones") {
      const { data, error } = await supabase
        .from("phone_unlocks")
        .select("listing_id, seller_phone")
        .eq("buyer_phone", body.buyer_phone)
        .eq("pin_hash", body.pin_hash);

      if (error) return json({ error: error.message }, 400);

      const phones: Record<string, string> = {};
      for (const row of data ?? []) phones[row.listing_id] = row.seller_phone;
      return json({ phones });
    }

    // 2. በCBE / Telebirr / Abyssinia የተከፈለ ደረሰኝ ማስገባት (Pending Verification)
    if (body.action === "submit_manual_payment") {
      const tx_ref = String(body.tx_ref || "").trim();
      const payment_method = String(body.payment_method || "cbe").trim();
      if (!tx_ref) return json({ error: "የደረሰኝ / Transaction Ref ያስፈልጋል" }, 400);

      const amount = body.kind === "buyer_unlock" ? 20 : 50;
      const { data, error } = await supabase
        .from("pending_payments")
        .insert({
          tx_ref,
          payment_method,
          amount,
          status: "pending",
          kind: body.kind,
          target_listing_id: body.target_listing_id ?? null,
          party_name: body.party_name ?? "",
          party_phone: body.party_phone ?? "",
          buyer_pin_hash: body.buyer_pin_hash ?? null,
          payload: body.payload ?? null,
        })
        .select()
        .single();

      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, status: "pending", tx_ref, payment: data });
    }

    // 3. Admin Actions
    const adminActions = new Set([
      "admin_verify",
      "admin_create_listing",
      "admin_update_listing",
      "admin_delete_listing",
      "admin_list_payments",
      "admin_approve_payment",
      "admin_reject_payment",
    ]);

    if (adminActions.has(body.action)) {
      const ok = await verifyAdminPin(body.admin_pin_hash, body.admin_pin);
      if (!ok) return json({ error: "Unauthorized admin PIN" }, 401);

      if (body.action === "admin_verify") {
        return json({ ok: true, role: "admin" });
      }

      if (body.action === "admin_list_payments") {
        const { data, error } = await supabase
          .from("pending_payments")
          .select("*")
          .order("created_at", { ascending: false })
          .limit(100);
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, payments: data ?? [] });
      }

      if (body.action === "admin_approve_payment") {
        const tx_ref = String(body.tx_ref || "").trim();
        if (!tx_ref) return json({ error: "Missing tx_ref" }, 400);

        const { data: payment, error: pErr } = await supabase
          .from("pending_payments")
          .select("*")
          .eq("tx_ref", tx_ref)
          .single();

        if (pErr || !payment) return json({ error: "Payment not found" }, 404);

        if (payment.kind === "buyer_unlock") {
          const listingId = payment.target_listing_id;
          const { data: listing } = await supabase
            .from("listings")
            .select("seller_phone")
            .eq("id", listingId)
            .single();

          if (listing?.seller_phone && payment.party_phone) {
            await supabase.from("phone_unlocks").insert({
              listing_id: listingId,
              buyer_phone: payment.party_phone,
              pin_hash: payment.buyer_pin_hash,
              seller_phone: listing.seller_phone,
            });
          }
        } else {
          const p = payment.payload || {};
          await supabase.from("listings").insert({
            category: p.category ?? "ባጃጅ",
            role: p.role ?? "",
            is_worker_listing: payment.kind === "worker",
            is_employer_job: payment.kind === "employer",
            title: p.title ?? "",
            location: p.location ?? "",
            price: Number(p.price ?? 0),
            urgent: Boolean(p.urgent),
            details: p.details ?? "",
            photos: Array.isArray(p.photos) ? p.photos : [],
            seller_phone: payment.party_phone ?? null,
            created_by_admin: false,
          });
        }

        const { error: uErr } = await supabase
          .from("pending_payments")
          .update({ status: "approved" })
          .eq("tx_ref", tx_ref);

        if (uErr) return json({ error: uErr.message }, 400);
        return json({ ok: true, status: "approved", tx_ref });
      }

      if (body.action === "admin_reject_payment") {
        const tx_ref = String(body.tx_ref || "").trim();
        const { error } = await supabase
          .from("pending_payments")
          .update({ status: "rejected" })
          .eq("tx_ref", tx_ref);
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, status: "rejected", tx_ref });
      }

      if (body.action === "admin_create_listing") {
        const p = body.payload || {};
        const { data, error } = await supabase
          .from("listings")
          .insert({
            category: p.category ?? "ባጃጅ",
            role: p.role ?? "",
            is_worker_listing: Boolean(p.is_worker_listing),
            is_employer_job: Boolean(p.is_employer_job),
            title: p.title ?? "",
            location: p.location ?? "",
            price: Number(p.price ?? 0),
            urgent: Boolean(p.urgent),
            details: p.details ?? "",
            photos: Array.isArray(p.photos) ? p.photos : [],
            seller_phone: body.party_phone ?? null,
            created_by_admin: true,
          })
          .select()
          .single();
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, listing: data });
      }

      if (body.action === "admin_update_listing") {
        const p = body.payload || {};
        const { data, error } = await supabase
          .from("listings")
          .update({
            title: p.title,
            price: Number(p.price ?? 0),
            location: p.location,
            urgent: Boolean(p.urgent),
            details: p.details ?? "",
          })
          .eq("id", body.id)
          .select()
          .single();
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, listing: data });
      }

      if (body.action === "admin_delete_listing") {
        const { error } = await supabase.from("listings").delete().eq("id", body.id);
        if (error) return json({ error: error.message }, 400);
        return json({ ok: true, deleted_id: body.id });
      }
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
