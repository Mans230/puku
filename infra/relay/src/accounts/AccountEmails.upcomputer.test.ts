import { expect, it } from "@effect/vitest";

import { accountEmailSender, deletionNotice } from "./AccountEmails.ts";

it("sends the deletion notice as Puku, with replies to our support inbox", () => {
  const notice = deletionNotice({
    from: accountEmailSender("zekohost.com").address,
    to: "user@example.com",
  });

  expect(notice.from).toEqual({ email: "noreply@mail.zekohost.com", name: "Puku" });
  expect(notice.replyTo).toBe("support@zekohost.com");
  expect(notice.subject).toBe("Your Puku account has been deleted");
  for (const body of [notice.text, notice.html]) {
    expect(body).toMatch(/\.puku(<\/span>)? folder in your home folder/);
    expect(body).toContain("support@zekohost.com");
    expect(body).not.toMatch(/\bT3\b|t3\.codes|t3\.tools|\.t3\b/i);
  }
  expect(notice.html).toContain(
    'src="https://raw.githubusercontent.com/Mans230/puku/main/apps/web/public/apple-touch-icon.png"',
  );
});
