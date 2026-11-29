import { NextResponse } from "next/server";
import { processTravelChat } from "@/lib/ai-engine";
import { getAuthenticatedUser } from "@/lib/auth";
import {
  ensureChatSession,
  getSessionInteractionId,
  listChatMessages,
  saveChatMessage,
  updateSessionContext,
  upsertTrip,
} from "@/lib/db";
import type { ChatMessage, TravelPreferences, TripPlan } from "@/types/travel";

export async function POST(request: Request) {
  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: "Authentication required" }, { status: 401 });
    }

    const body = await request.json();
    const sessionId: string = body.sessionId || "default-session";
    const message: string = String(body.message || "").trim();
    const preferences: TravelPreferences = body.preferences;
    const currentTrip: TripPlan | null = body.currentTrip ?? null;
    const apiKeyHeader = request.headers.get("x-gemini-api-key") || undefined;

    if (!message) {
      return NextResponse.json({ error: "Message is required" }, { status: 400 });
    }

    await ensureChatSession(
      user.id,
      sessionId,
      preferences?.language || "en",
      currentTrip ? currentTrip.title : message.slice(0, 48)
    );

    const userMsg: ChatMessage = {
      id: `msg-u-${Date.now()}`,
      role: "user",
      content: message,
      createdAt: new Date().toISOString(),
    };
    await saveChatMessage(user.id, sessionId, userMsg);

    const prevInteractionId = await getSessionInteractionId(user.id, sessionId);
    const priorHistory = (await listChatMessages(user.id, sessionId))
      .slice(-8)
      .map((m) => ({ role: m.role, content: m.content }));

    const result = await processTravelChat({
      message,
      preferences,
      currentTrip,
      history: priorHistory,
      apiKey: apiKeyHeader,
      previousInteractionId: prevInteractionId,
    });

    if (result.tripPlan && result.tripPlan.isFavorite) {
      await upsertTrip(result.tripPlan, user.id);
    }

    await updateSessionContext(
      user.id,
      sessionId,
      result.tripPlan?.id ?? null,
      result.previousInteractionId,
      result.tripPlan,
      result.tripPlan?.title
    );

    const assistantMsg: ChatMessage = {
      id: `msg-a-${Date.now() + 1}`,
      role: "assistant",
      content: result.replyText,
      createdAt: new Date().toISOString(),
      engine: result.engine,
      tripUpdated: Boolean(result.tripPlan),
      suggestions: result.suggestions,
      adjustmentSummary: result.adjustmentSummary,
    };
    await saveChatMessage(user.id, sessionId, assistantMsg);

    return NextResponse.json({
      sessionId,
      assistantMessage: assistantMsg,
      tripPlan: result.tripPlan,
      suggestions: result.suggestions,
      weather: result.weather,
      countryInfo: result.countryInfo,
      exchangeRates: result.exchangeRates,
      previousInteractionId: result.previousInteractionId,
      engine: result.engine,
      geminiError: result.geminiError,
    });
  } catch (err) {
    console.error("Chat API error:", err);
    return NextResponse.json(
      { error: "Failed to process travel query" },
      { status: 500 }
    );
  }
}
