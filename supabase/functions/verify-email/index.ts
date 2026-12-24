
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const disposableDomains = new Set([
  "tempmail.com",
  "temp-mail.org",
  "guerrillamail.com",
  "mailinator.com",
  "10minutemail.com",
  "yopmail.com",
  "throwawaymail.com",
]);

async function dnsLookup(domain: string, type: string) {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`;

  const response = await fetch(url, {
    headers: { accept: "application/dns-json" },
  });

  if (!response.ok) throw new Error("DNS lookup failed");

  return await response.json();
}

async function checkEmail(rawEmail: string) {
  const email = rawEmail.trim().toLowerCase();

  const result = {
    email,
    status: "unknown",
    reason: "",
  };

  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  if (!emailPattern.test(email)) {
    return { ...result, status: "invalid", reason: "Invalid email format" };
  }

  const domain = email.split("@")[1];

  if (disposableDomains.has(domain)) {
    return {
      ...result,
      status: "disposable",
      reason: "Disposable email domain",
    };
  }

  try {
    const mx = await dnsLookup(domain, "MX");

    if (mx.Status === 3) {
      return {
        ...result,
        status: "invalid",
        reason: "Email domain does not exist",
      };
    }

    if (mx.Answer?.some((record: { type: number }) => record.type === 15)) {
      return {
        ...result,
        status: "valid_domain",
        reason: "Domain has mail servers; mailbox not confirmed",
      };
    }

    const [a, aaaa] = await Promise.all([
      dnsLookup(domain, "A"),
      dnsLookup(domain, "AAAA"),
    ]);

    if (a.Answer?.length || aaaa.Answer?.length) {
      return {
        ...result,
        status: "unknown",
        reason: "No MX record; domain has an address record",
      };
    }

    return {
      ...result,
      status: "invalid",
      reason: "No mail server or domain address found",
    };
  } catch {
    return {
      ...result,
      status: "unknown",
      reason: "DNS lookup could not be completed",
    };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: corsHeaders },
    );
  }

  try {
    const body = await req.json();
    const emails = body.emails;

    if (
      !Array.isArray(emails) ||
      emails.length === 0 ||
      emails.length > 50 ||
      !emails.every((email) => typeof email === "string")
    ) {
      return Response.json(
        { error: "Provide between 1 and 50 email addresses" },
        { status: 400, headers: corsHeaders },
      );
    }

    const results = [];

    for (const email of emails) {
      results.push(await checkEmail(email));
    }

    return Response.json(
      { results },
      { headers: corsHeaders },
    );
  } catch {
    return Response.json(
      { error: "Invalid request" },
      { status: 400, headers: corsHeaders },
    );
  }
});

