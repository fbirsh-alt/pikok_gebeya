Import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const { bankType, txId, expectedAmount, yourAccountSuffix } = await req.json();
    const cleanTx = String(txId || "").trim().toUpperCase();
    if (!cleanTx) throw new Error("txId is required");

    let url = "";
    if (bankType === "telebirr") {
      url = `https://transactioninfo.ethiotelecom.et/receipt/${encodeURIComponent(cleanTx)}`;
    } else if (bankType === "cbe") {
      url = `https://apps.cbe.com.et:100/?id=${encodeURIComponent(cleanTx)}`;
    } else {
      throw new Error("Unsupported bankType");
    }

    const res = await fetch(url);
    if (!res.ok) {
      return new Response(
        JSON.stringify({ verified: false, message: "ሪሲቱ በባንኩ ሲስተም አልተገኘም።" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const html = await res.text();
    const amountOk = expectedAmount ? html.includes(String(expectedAmount)) : true;
    const acctOk = yourAccountSuffix ? html.includes(String(yourAccountSuffix)) : true;

    return new Response(
      JSON.stringify({
        verified: amountOk && acctOk,
        receiptUrl: url,
        message: (amountOk && acctOk)
          ? "ሪሲቱ በኦንላይን ተረጋግጧል።"
          : "ሪሲቱ አለ፤ ነገር ግን የብር መጠን ወይም የአካውንት መጨረሻ አልተመሳሰለም።",
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ verified: false, message: err instanceof Error ? err.message : "Error" }),
      { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
}); 
