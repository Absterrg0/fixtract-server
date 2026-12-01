import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import {
  __resetProfileImageSignCacheForTests,
  collectProfileImageUrls,
  profileImageKeyFor,
  signProfileImageUrl,
  withSignedProfileImages,
} from "../../utils/profileImage";
import { signProfileImages } from "../../middlewares/signProfileImages";
import { GetCurrentUser } from "../../handlers";

// FT4-4.2: uploaded profile pictures live in the PRIVATE bucket. The stored
// object URL is a 403 in the browser (the client's broken image in chat);
// every response must carry a signed URL, and /me must return the picture at
// all (profile settings showed the letter placeholder).

const USER = "64b000000000000000000001";
const BUCKET = "https://fixera-uploads.s3.us-east-1.amazonaws.com";
const PICTURE = `${BUCKET}/profile-images/${USER}/1730000000000-aabbccddeeff0011.png`;
const OTHER_PICTURE = `${BUCKET}/profile-images/64b000000000000000000002/1730000000001-aabbccddeeff0012.jpg`;
const DAY = new Date("2026-11-03T08:15:00.000Z");
const isSigned = (value: unknown) => typeof value === "string" && new URL(value).searchParams.has("X-Amz-Signature");

beforeEach(() => __resetProfileImageSignCacheForTests());

describe("profile picture signing", () => {
  it("signs an uploaded profile picture with a 7-day URL aligned to the 6-day window", async () => {
    const signed = String(await signProfileImageUrl(PICTURE, DAY));
    expect(signed.startsWith(`${PICTURE}?`)).toBe(true);
    const params = new URL(signed).searchParams;
    expect(params.get("X-Amz-Expires")).toBe("604800");
    expect(params.get("X-Amz-Date")).toBe("20261103T000000Z");
    // Same URL for the whole window (browser and next/image caches stay warm).
    expect(await signProfileImageUrl(PICTURE, new Date("2026-11-08T23:00:00.000Z"))).toBe(signed);
  });

  it("only signs keys under profile-images/ in the upload bucket", () => {
    expect(profileImageKeyFor(PICTURE)).toBe(`profile-images/${USER}/1730000000000-aabbccddeeff0011.png`);
    for (const value of [
      `${BUCKET}/id-proof/${USER}/passport.png`,
      `${BUCKET}/profile-images/${USER}/..%2F..%2Fid-proof/x.png`,
      `https://evil.example.com/profile-images/${USER}/a.png`,
      `${PICTURE}?X-Amz-Signature=abc`,
      "https://lh3.googleusercontent.com/a/avatar.png",
      "data:image/png;base64,AAAA",
      "",
      null,
      42,
    ]) {
      expect(profileImageKeyFor(value)).toBeNull();
    }
  });

  it("signs every profileImage in nested payloads (chat conversations, messages, search cards) without mutating them", async () => {
    const body = {
      success: true,
      data: {
        conversations: [
          { _id: "c1", customerId: { name: "Farouk", profileImage: PICTURE }, professionalId: { name: "Pro", profileImage: null } },
          { _id: "c2", customerId: { name: "Ibtissam", profileImage: OTHER_PICTURE }, lastMessage: { senderId: { profileImage: PICTURE } } },
        ],
        external: { profileImage: "https://lh3.googleusercontent.com/a/x.png" },
        attachments: [{ url: `${BUCKET}/chat/${USER}/a.png` }],
      },
    };
    const snapshot = JSON.stringify(body);
    expect(collectProfileImageUrls(body)).toEqual([PICTURE, OTHER_PICTURE, PICTURE]);
    const signed: any = await withSignedProfileImages(body, DAY);
    expect(JSON.stringify(body)).toBe(snapshot);
    expect(isSigned(signed.data.conversations[0].customerId.profileImage)).toBe(true);
    expect(isSigned(signed.data.conversations[1].customerId.profileImage)).toBe(true);
    expect(signed.data.conversations[1].lastMessage.senderId.profileImage).toBe(signed.data.conversations[0].customerId.profileImage);
    expect(signed.data.conversations[0].professionalId.profileImage).toBeNull();
    expect(signed.data.external.profileImage).toBe("https://lh3.googleusercontent.com/a/x.png");
    // Other private files are NOT signed by this mechanism.
    expect(signed.data.attachments[0].url).toBe(`${BUCKET}/chat/${USER}/a.png`);
    // Untouched branches are shared, not copied.
    expect(signed.data.attachments).toBe(body.data.attachments);
  });

  it("walks mongoose documents through toJSON like res.json would", async () => {
    class FakeDocument { $__ = {}; toJSON() { return { name: "Farouk", profileImage: PICTURE }; } }
    const doc = new FakeDocument();
    const signed: any = await withSignedProfileImages({ user: doc }, DAY);
    expect(isSigned(signed.user.profileImage)).toBe(true);
  });

  it("returns the body unchanged when nothing needs signing", async () => {
    const body = { results: [{ name: "x", profileImage: null }] };
    expect(await withSignedProfileImages(body, DAY)).toBe(body);
  });
});

describe("signProfileImages middleware + /me", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    const app = express();
    app.use("/api", signProfileImages);
    app.get("/api/chat", (_req, res) => res.json({ success: true, data: [{ customerId: { name: "F", profileImage: PICTURE } }] }));
    app.get("/api/plain", (_req, res) => res.status(201).json({ ok: true, items: [1, 2] }));
    app.get("/api/user/me", (req, res, next) => {
      (req as any).user = { _id: USER, name: "Farouk Customer", email: "f@example.com", role: "customer", profileImage: PICTURE };
      return GetCurrentUser(req, res, next);
    });
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("every API response carries a signed (loadable) profile picture URL", async () => {
    const first = await (await fetch(`${base}/api/chat`)).json();
    expect(isSigned(first.data[0].customerId.profileImage)).toBe(true);
    // A second response is served from the signing cache with the same URL.
    const second = await (await fetch(`${base}/api/chat`)).json();
    expect(second.data[0].customerId.profileImage).toBe(first.data[0].customerId.profileImage);
  });

  it("leaves bodies without a profile picture and the status code untouched", async () => {
    const response = await fetch(`${base}/api/plain`);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true, items: [1, 2] });
  });

  it("/me returns the uploaded profile picture (signed) so profile settings and the header can show it", async () => {
    const me = await (await fetch(`${base}/api/user/me`)).json();
    expect(me.user.name).toBe("Farouk Customer");
    expect(me.user.profileImage?.startsWith(`${PICTURE}?`)).toBe(true);
    expect(isSigned(me.user.profileImage)).toBe(true);
  });
});
