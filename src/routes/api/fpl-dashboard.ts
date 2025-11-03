import { createFileRoute } from "@tanstack/react-router";
import { eq } from "drizzle-orm";
import { db } from "@/db/index";
import { userTeamData } from "@/db/schema";
import { computeRecommendations } from "@/lib/fpl/recommendations";
import {
	buildRoster,
	calculateAvgPointsPerWeek,
	convertPrice,
	getPositionName,
	getTeamName,
} from "@/lib/fpl/transformers";
import type {
	FplBootstrapPlayer,
	FplDashboardData,
	FplEntryHistoryEvent,
	FplManagerStats,
	FplRosterPlayer,
	FplTeamPick,
	FplTransfer,
	LeagueComparison,
} from "@/types/fpl";
import { getSession } from "@/utils/auth-server";

const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const MAX_STACKED_FREE_TRANSFERS = 2;

function calculateFreeTransfersAvailable({
	historyEvents,
	lastCompletedEvent,
}: {
	historyEvents: FplEntryHistoryEvent[];
	lastCompletedEvent: number | null;
}): number {
	if (!lastCompletedEvent || lastCompletedEvent < 1) {
		return 1;
	}

	const orderedEvents = historyEvents
		.filter((event) => event.event > 0 && event.event <= lastCompletedEvent)
		.sort((a, b) => a.event - b.event);

	let freeTransfers = 1;

	for (const event of orderedEvents) {
		const transfersUsed = Number.isFinite(event.event_transfers)
			? event.event_transfers
			: 0;
		const unusedTransfers = Math.max(0, freeTransfers - transfersUsed);
		freeTransfers = Math.min(MAX_STACKED_FREE_TRANSFERS, unusedTransfers + 1);

		const chip =
			typeof event.chipPlayed === "string"
				? event.chipPlayed.toLowerCase().replace(/[\s_-]/g, "")
				: null;
		if (chip === "wildcard" || chip === "freehit") {
			freeTransfers = 1;
		}
	}

	return freeTransfers;
}

export const Route = createFileRoute("/api/fpl-dashboard")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				try {
					const session = await getSession(request);

					if (!session?.user) {
						return Response.json({ error: "Unauthorized" }, { status: 401 });
					}

					const fplTeamId = session.user.fplTeamId;
					const fplLeagueId = session.user.fplLeagueId;

					if (!fplTeamId || !fplLeagueId) {
						return Response.json({
							roster: [],
							manager: null,
							league: null,
							needsSetup: true,
							message:
								"No FPL team or league connected. Please update your profile.",
						});
					}

					const [userTeamRow] = await db
						.select({
							dashboardCache: userTeamData.dashboardCache,
							dashboardCacheUpdatedAt: userTeamData.dashboardCacheUpdatedAt,
						})
						.from(userTeamData)
						.where(eq(userTeamData.userId, session.user.id))
						.limit(1);

					const { dashboardCache = null, dashboardCacheUpdatedAt = null } =
						userTeamRow ?? {};
					const cacheTimestamp = dashboardCacheUpdatedAt
						? new Date(dashboardCacheUpdatedAt)
						: null;
					const canUseCache =
						dashboardCache !== null &&
						cacheTimestamp !== null &&
						Date.now() - cacheTimestamp.getTime() < CACHE_TTL;

					if (canUseCache) {
						return Response.json(dashboardCache as FplDashboardData);
					}

					const [
						bootstrapResponse,
						teamResponse,
						leagueResponse,
						historyResponse,
						transfersResponse,
					] = await Promise.all([
						fetch("https://fantasy.premierleague.com/api/bootstrap-static/"),
						fetch(`https://fantasy.premierleague.com/api/entry/${fplTeamId}/`),
						fetch(
							`https://fantasy.premierleague.com/api/leagues-classic/${fplLeagueId}/standings/`,
						),
						fetch(
							`https://fantasy.premierleague.com/api/entry/${fplTeamId}/history/`,
						),
						fetch(
							`https://fantasy.premierleague.com/api/entry/${fplTeamId}/transfers/`,
						),
					]);

					if (
						!bootstrapResponse.ok ||
						!teamResponse.ok ||
						!leagueResponse.ok ||
						!historyResponse.ok ||
						!transfersResponse.ok
					) {
						throw new Error("Failed to fetch from FPL API");
					}

					const bootstrapData = await bootstrapResponse.json();
					const teamData = await teamResponse.json();
					const leagueData = await leagueResponse.json();
					const historyData = await historyResponse.json();
					const transfersData = await transfersResponse.json();

					const currentEvent =
						teamData?.current_event ??
						bootstrapData?.events?.find(
							(event: { is_current?: boolean }) => event?.is_current,
						)?.id;

					if (!currentEvent) {
						throw new Error("Unable to determine current gameweek");
					}

					const picksResponse = await fetch(
						`https://fantasy.premierleague.com/api/entry/${fplTeamId}/event/${currentEvent}/picks/`,
					);

					if (!picksResponse.ok) {
						throw new Error("Failed to fetch team picks from FPL API");
					}

					const picksData = await picksResponse.json();

					// Get players and picks
					const players: FplBootstrapPlayer[] = bootstrapData.elements;
					const picks: FplTeamPick[] = Array.isArray(picksData?.picks)
						? picksData.picks
						: [];

					if (picks.length === 0) {
						return Response.json({
							roster: [],
							manager: null,
							league: null,
							message: "No picks returned for the current gameweek.",
						});
					}

					const roster: FplRosterPlayer[] = buildRoster({ picks, players });

					const historyEvents: FplEntryHistoryEvent[] = Array.isArray(
						historyData?.current,
					)
						? historyData.current.map((event: Record<string, unknown>) => ({
								event: (event.event as number) || 0,
								event_transfers: (event.event_transfers as number) || 0,
								event_transfers_cost:
									(event.event_transfers_cost as number) || 0,
								value: (event.value as number) || 0,
								bank: (event.bank as number) || 0,
								chipPlayed: (event.chipPlayed ??
									event.chip ??
									event.chip_played) as string | null | undefined,
							}))
						: [];

					const eventsList = Array.isArray(bootstrapData?.events)
						? bootstrapData.events
						: [];

					const currentEventMeta = eventsList.find(
						(event: Record<string, unknown>) => event?.is_current === true,
					) as Record<string, unknown> | undefined;
					const previousEventMeta = eventsList.find(
						(event: Record<string, unknown>) => event?.is_previous === true,
					) as Record<string, unknown> | undefined;
					const nextEventMeta = eventsList.find(
						(event: Record<string, unknown>) => event?.is_next === true,
					) as Record<string, unknown> | undefined;

					const getEventId = (
						event: Record<string, unknown> | undefined,
					): number | null => (typeof event?.id === "number" ? event.id : null);

					const nextEventId = getEventId(nextEventMeta);
					const currentEventIdFromMeta = getEventId(currentEventMeta);
					const previousEventId = getEventId(previousEventMeta);

					const lastCompletedEvent =
						previousEventId ??
						(currentEventMeta?.finished === true &&
						currentEventIdFromMeta !== null
							? currentEventIdFromMeta
							: typeof currentEvent === "number"
								? Math.max(0, currentEvent - 1)
								: null);

					let upcomingEvent =
						nextEventId ??
						currentEventIdFromMeta ??
						(typeof currentEvent === "number" ? currentEvent : null);

					if (
						typeof upcomingEvent !== "number" &&
						typeof lastCompletedEvent === "number"
					) {
						upcomingEvent = lastCompletedEvent + 1;
					}

					const freeTransfersAvailable = calculateFreeTransfersAvailable({
						historyEvents,
						lastCompletedEvent,
					});

					const transfers: FplTransfer[] = Array.isArray(transfersData)
						? transfersData
								.map((transfer: Record<string, unknown>) => ({
									event: (transfer.event as number) || 0,
									element_in: (transfer.element_in as number) || 0,
									element_out: (transfer.element_out as number) || 0,
									time: (transfer.time as string) || "",
								}))
								.filter((transfer) => transfer.event > 0)
						: [];

					const transfersForUpcomingWeek =
						typeof upcomingEvent === "number"
							? transfers.filter((transfer) => transfer.event === upcomingEvent)
									.length
							: 0;

					const transfersRemaining = Math.max(
						0,
						freeTransfersAvailable - transfersForUpcomingWeek,
					);

					const manager: FplManagerStats = {
						totalPoints: teamData.summary_overall_points || 0,
						currentGameweek: upcomingEvent ?? currentEvent,
						transfersRemaining,
						bankBalance: (teamData.last_deadline_bank || 0) / 10, // Convert from 0.1 units
						squadValue: (teamData.last_deadline_value || 0) / 10, // Convert from 0.1 units
					};

					const standings = leagueData?.standings?.results || [];
					const userStanding = standings.find(
						(s: { entry: number }) => s.entry === parseInt(fplTeamId, 10),
					);

					let league: LeagueComparison | null = null;
					if (userStanding) {
						const userRank = userStanding.rank;
						const userPoints = userStanding.total;
						const userAvgPPW = calculateAvgPointsPerWeek(
							userPoints,
							currentEvent,
						);

						// Find the manager directly above (lower rank number = better position)
						const rivalAbove = standings.find(
							(s: { rank: number }) => s.rank === userRank - 1,
						);

						if (rivalAbove) {
							const rivalPoints = rivalAbove.total;
							const rivalAvgPPW = calculateAvgPointsPerWeek(
								rivalPoints,
								currentEvent,
							);
							const ppwGap = userAvgPPW - rivalAvgPPW;

							league = {
								userRank,
								rivalAbove: {
									name: rivalAbove.player_name,
									points: rivalPoints,
									avgPointsPerWeek: rivalAvgPPW,
								},
								pointsGap: rivalPoints - userPoints,
								ppwGap,
								userAvgPointsPerWeek: userAvgPPW,
							};
						} else {
							// User is first place
							league = {
								userRank,
								rivalAbove: {
									name: "League Leader",
									points: userPoints,
									avgPointsPerWeek: userAvgPPW,
								},
								pointsGap: 0,
								ppwGap: 0,
								userAvgPointsPerWeek: userAvgPPW,
							};
						}
					}

					const allPlayers = players.map((player) => ({
						id: player.id,
						name: player.web_name,
						team: getTeamName(player.team),
						position: getPositionName(player.element_type),
						price: convertPrice(player.now_cost),
						form: parseFloat(player.form || "0") || 0,
						pointsPerGame: parseFloat(player.points_per_game || "0") || 0,
						expectedPoints:
							parseFloat(player.ep_next || player.ep_this || "0") || 0,
					}));

					const recs = computeRecommendations(roster, allPlayers);

					const dashboardData: FplDashboardData = {
						roster,
						manager,
						league: league || {
							userRank: 0,
							rivalAbove: {
								name: "Unknown",
								points: 0,
								avgPointsPerWeek: 0,
							},
							pointsGap: 0,
							ppwGap: 0,
							userAvgPointsPerWeek: 0,
						},
						recommendations: recs.items,
					};

					await db
						.update(userTeamData)
						.set({
							dashboardCache: dashboardData,
							dashboardCacheUpdatedAt: new Date(),
						})
						.where(eq(userTeamData.userId, session.user.id));

					return Response.json(dashboardData);
				} catch (error) {
					console.error("FPL dashboard API error:", error);
					return Response.json(
						{ error: "Failed to fetch dashboard data" },
						{ status: 500 },
					);
				}
			},
		},
	},
});
