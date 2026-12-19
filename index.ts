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

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );
    const chapaKey = Deno.env.get("CHAPA_SECRET_KEY") ?? "";
    const body = await req.json();

    if (body.action === "get_unlocked_phones") {
      const { data } = await supabase
        .from("phone_unlocks")
        .select("listing_id, seller_phone")
        .eq("buyer_phone", body.buyer_phone)
        .eq("pin_hash", body.pin_hash);

      const phones: Record<string, string> = {};
      for (const row of data ?? []) phones[row.listing_id] = row.seller_phone;
      return json({ phones });
    }

    if (body.action === "init_payment") {
      const tx_ref = `delalaw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const amount = body.kind === "buyer_unlock" ? "20" : "50";

      const chapaRes = await fetch("https://api.chapa.co/v1/transaction/initialize", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${chapaKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount,
          currency: "ETB",
          phone_number: body.party_phone,
          first_name: body.party_name || "Customer",
          tx_ref,
          return_url: body.return_url,
        }),
      });

      const chapaData = await chapaRes.json();
      const checkout_url = chapaData?.data?.checkout_url;
      if (!chapaRes.ok || !checkout_url) {
        return json({ error: chapaData?.message || "Chapa init failed" }, 400);
      }

      await supabase.from("pending_payments").insert({
        tx_ref,
        kind: body.kind,
        target_listing_id: body.target_listing_id ?? null,
        party_name: body.party_name,
        party_phone: body.party_phone,
        buyer_pin_hash: body.buyer_pin_hash ?? null,
        payload: body.payload ?? null,
      });

      return json({ checkout_url, tx_ref });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});