import nodemailer from "nodemailer";
import { Polar } from "@polar-sh/sdk";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { db } from "~/server/db";
import { polar, checkout, portal, webhooks } from "@polar-sh/better-auth";
import { env } from "~/env";
import {
  PASSWORD_REGEX,
  POLAR_PRODUCER_PACK_ID,
  POLAR_STARTER_PACK_ID,
  POLAR_STUDIO_PACK_ID,
} from "~/lib/constants";
import { createAuthMiddleware, APIError } from "better-auth/api";
import { getVerificationEmailHtml } from "~/lib/email-templates";

const mailer = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: env.GMAIL_USER,
    pass: env.GMAIL_APP_PASSWORD,
  },
});

const polarClient = new Polar({
  accessToken: env.POLAR_ACCESS_TOKEN,
  server: "sandbox",
});

export const auth = betterAuth({
  database: prismaAdapter(db, {
    provider: "postgresql",
  }),
  session: {
    cookieCache: {
      enabled: env.NODE_ENV === "production",
      maxAge: 60 * 60, // 60 mins in prod
    },
  },
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 32,
    requireEmailVerification: true,
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/sign-up/email") {
        const password = (ctx.body as Record<string, unknown>)?.password as
          | string
          | undefined;

        if (password && !PASSWORD_REGEX.test(password)) {
          throw new APIError("BAD_REQUEST", {
            message:
              "Password must be 8-32 characters and include at least one uppercase letter, one lowercase letter, one digit, and one special character.",
          });
        }
      }
    }),
  },
  emailVerification: {
    sendOnSignUp: true,
    sendOnSignIn: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      const displayName = user.name?.trim() || "there";
      const htmlContent = getVerificationEmailHtml({
        name: displayName,
        url,
        appUrl: env.NEXT_PUBLIC_APP_URL,
      });

      void mailer
        .sendMail({
          from: `"Sonauto" <${env.GMAIL_USER}>`,
          to: user.email,
          subject: "Verify your Sonauto email",
          html: htmlContent,
          text: `Hi ${displayName},\n\nThanks for signing up! Your 10 free credits are ready — confirm your account to start generating your first track:\n\n${url}\n\nIf you didn't create a Sonauto account, you can safely delete this email.`,
        })
        .catch((err) => {
          console.error("[Email] Failed to send verification email:", err);
        });
    },
  },
  plugins: [
    polar({
      client: polarClient,
      createCustomerOnSignUp: true,
      use: [
        checkout({
          products: [
            // Starter pack: $5 — 60 credits
            {
              productId: POLAR_STARTER_PACK_ID,
              slug: "starter",
            },
            // Producer pack: $12 — 160 credits
            {
              productId: POLAR_PRODUCER_PACK_ID,
              slug: "producer",
            },
            // Studio pack: $20 — 300 credits
            {
              productId: POLAR_STUDIO_PACK_ID,
              slug: "studio",
            },
          ],
          successUrl: "/dashboard?status=success&checkout_id={CHECKOUT_ID}",
          authenticatedUsersOnly: true,
          returnUrl: `${env.NEXT_PUBLIC_APP_URL}/dashboard`,
        }),
        portal({ returnUrl: `${env.NEXT_PUBLIC_APP_URL}/dashboard` }),
        webhooks({
          secret: env.POLAR_WEBHOOK_SECRET,
          onOrderPaid: async (payload) => {
            const order = payload.data;
            const userId = order.customer.externalId as string | undefined;
            const rawCredits = order.product?.metadata.credits_to_add;
            const creditsToAdd = Number(rawCredits ?? 0);
            const finalCreditsToAdd = isNaN(creditsToAdd) ? 0 : creditsToAdd;

            if (userId && finalCreditsToAdd > 0) {
              try {
                await db.user.update({
                  where: { id: userId },
                  data: {
                    credits: { increment: creditsToAdd },
                  },
                });

                console.log(
                  `[Polar Webhook] Successfully added ${creditsToAdd} credits to user ${userId}`,
                );
              } catch (error) {
                console.error(
                  `[Polar Webhook] Failed to update credits for user ${userId}:`,
                  error,
                );
              }
            } else {
              console.warn(
                "[Polar Webhook] Ignored order: Missing userId or credits_to_add",
                { userId, creditsToAdd, orderId: order.id },
              );
            }
          },
        }),
      ],
    }),
  ],
});

export type Session = typeof auth.$Infer.Session;
