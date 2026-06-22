import { NextRequest, NextResponse } from "next/server";

import { BRANDS, ALL_PLATFORMS, DAY_ORDER, type BrandSlug } from "@/data/weekly-social/brand-config";
import {
  pickWeekLoranneFromPool,
  getTrackTitle,
  getAlbumTitle,
  getTrackLang,
  getDayMood,
  LORANNE_ROTATION,
} from "@/data/weekly-social/weekly-rotation";
import { pickWeekAG } from "@/data/weekly-social/ag-picker";
import { scheduleFor, currentYear } from "@/lib/weekly-social/schedule";
import { buildLoranneCaptions, buildAGCaptions } from "@/lib/weekly-social/captions";
import { findTrackUrl, extractTrackNumbers, closestTrackNumber } from "@/lib/weekly-social/clip-picker";
import { savePlan } from "@/lib/weekly-social/plan-storage";
import type { WeeklyPlan, WeeklyPost } from "@/lib/weekly-social/types";
import { createSupabaseAdminClient } from "@/lib/supabase-server";
import { runSuggest } from "@/lib/shorts/suggest-core";
import { runSuggestAG } from "@/lib/shorts/suggest-ag-core";
import { getLoranneStanzas, getLoranneStanzasWithKind, detectClipStartStanzaIdx, sanitizeLyricLine } from "@/lib/shorts/lyrics-stanzas";
import { generateAGStory } from "@/lib/shorts/ag-story-generator";
import { loadAGHistory } from "@/lib/shorts/ag-history";
import { generateLoranneSynopsis } from "@/lib/shorts/loranne-synopsis-generator";
import { ALL_LYRICS } from "@/lib/loranne";
import { deriveMotionSeed, loranneTrackId, agTrackId } from "@/lib/shorts/motion-seed";

export const dynamic = "force-dynamic";
export const maxDuration = 60; // Hobby plan limit. Scribe acontece no GHA worker.

/**
 * POST /api/admin/weekly/plan
 * Body: { week: number, year?: number, brands?: ("loranne"|"ancient-ground")[] }
 *
 * Para cada marca:
 *   1. Determina os posts via rotação determinística.
 *   2. Atribui motionSeed (variant + accent + speed + phase + density +
 *      direction) por hash do trackId — fingerprint visual estável: mesma
 *      faixa renderiza sempre com o mesmo fundo.
 *   3. Resolve URL do MP3 (bucket audios/albums/<slug>).
 *   4. Chama suggest/suggest-ag para versos+captions.
 *   5. Calcula data+hora por plataforma.
 *   6. Grava em course-assets/weekly-social/<year>-W<NN>/<brand>-plan.json.
 *
 * Sem clip pools — vídeo é renderizado programaticamente via Remotion.
 */

type Body = {
  week?: number;
  year?: number;
  brands?: BrandSlug[];
};

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const BUCKET_AUDIOS = "audios";

/** Falha graciosa por tempo: liberta o budget dos 60s do serverless quando
 *  uma chamada Claude encrava. Sem isto, um único synopsis lento estoura a
 *  função toda e a plataforma devolve uma página de erro em texto (que o
 *  cliente via como "Unexpected token ... is not valid JSON"). */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} excedeu ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function listAlbumTracks(albumSlug: string) {
  const admin = createSupabaseAdminClient();
  if (!admin) throw new Error("SUPABASE_SERVICE_ROLE_KEY não configurada.");
  const { data, error } = await admin.storage
    .from(BUCKET_AUDIOS)
    .list(`albums/${albumSlug}`, { limit: 500, sortBy: { column: "name", order: "asc" } });
  if (error) throw new Error(`list ${albumSlug}: ${error.message}`);
  return (data || [])
    .filter((f) => /\.(mp3|wav|m4a|flac|ogg)$/i.test(f.name))
    .map((f) => ({
      name: f.name,
      url: `${SUPABASE_URL}/storage/v1/object/public/${BUCKET_AUDIOS}/albums/${albumSlug}/${f.name}`,
    }));
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as Body;
    const week = Number(body.week);
    const year = Number(body.year ?? currentYear());
    if (!Number.isFinite(week) || week < 1 || week > 53) {
      return NextResponse.json({ erro: "week (1-53) obrigatória" }, { status: 400 });
    }

    const brands: BrandSlug[] = body.brands && body.brands.length > 0
      ? body.brands
      : ["loranne", "ancient-ground"];

    const plans: Partial<Record<BrandSlug, WeeklyPlan>> = {};
    const errors: { brand: BrandSlug; postId?: string; message: string }[] = [];
    // Albums Loranne ignorados por não terem MP3 em Supabase. Lista vai
    // para a resposta para a UI poder dizer ao user quais é que ainda
    // precisam de upload.
    const loranneSkippedAlbums: string[] = [];

    // ─── Loranne ────────────────────────────────────────────────────────
    if (brands.includes("loranne")) {
      const brand = BRANDS.loranne;

      // Pre-flight: descobre quais álbuns da rotação têm MP3 em Supabase.
      // O `LORANNE_AVAILABLE_ALBUMS` em weekly-rotation.ts é otimista (lista
      // o que SE PRETENDE produzir), mas pode haver álbuns ainda sem MP3
      // upload (ex.: sangue-mae). Sem este filtro, `pickWeeklyLoranne`
      // entregava um entry desses e a chamada `listAlbumTracks` mais abaixo
      // falhava com "Sem MP3 nenhum em audios/albums/<slug>/".
      // Listamos uma vez por álbum único (paralelo) e filtramos a rotação.
      const uniqueAlbums = [...new Set(LORANNE_ROTATION.map((e) => e.albumSlug))];
      // Guarda as listas de faixas do pre-flight para reutilizar abaixo — sem
      // isto, cada um dos 7 dias voltava a chamar listAlbumTracks do mesmo
      // álbum (7 round-trips Supabase redundantes na parte mais quente).
      const tracksByAlbum = new Map<string, Awaited<ReturnType<typeof listAlbumTracks>>>();
      const availResults = await Promise.all(
        uniqueAlbums.map(async (slug) => {
          try {
            const tracks = await listAlbumTracks(slug);
            tracksByAlbum.set(slug, tracks);
            return { slug, has: tracks.length > 0 };
          } catch {
            tracksByAlbum.set(slug, []);
            return { slug, has: false };
          }
        }),
      );
      const skippedAlbums = availResults.filter((r) => !r.has).map((r) => r.slug);
      loranneSkippedAlbums.push(...skippedAlbums);
      const availablePool = LORANNE_ROTATION.filter(
        (e) => !skippedAlbums.includes(e.albumSlug),
      );
      if (skippedAlbums.length > 0) {
        console.log(
          `[weekly/plan] álbuns Loranne sem MP3 em audios/albums/ — ignorados: ${skippedAlbums.join(", ")}`,
        );
      }
      if (availablePool.length === 0) {
        return NextResponse.json(
          {
            erro: "Nenhum álbum Loranne tem MP3 em audios/albums/. Faz upload de pelo menos um álbum antes de gerar o plano.",
            loranneSkippedAlbums,
          },
          { status: 500 },
        );
      }

      // Os 7 picks da semana derivam SÓ do pool com áudios prontos. Mesma
      // lógica de mood/no-repeat-album, mas a partir do subconjunto.
      const weekPicks = pickWeekLoranneFromPool(week, availablePool);

      // Processa os 7 dias em paralelo — cada track faz Supabase list +
      // Claude synopsis (com cache). Sequencial estoura os 60s no
      // primeiro run sem cache.
      const dayEntries = brand.publishDays.map((day) => ({
        day,
        entry: weekPicks[DAY_ORDER.indexOf(day)],
      }));

      const results = await Promise.all(dayEntries.map(async ({ day, entry }) => {
        const albumTitle = getAlbumTitle(entry.albumSlug);
        const mood = getDayMood(DAY_ORDER.indexOf(day));
        try {
          // Reutiliza a listagem do pre-flight; o await é só fallback defensivo.
          const tracks = tracksByAlbum.get(entry.albumSlug)
            ?? await listAlbumTracks(entry.albumSlug);
          if (tracks.length === 0) {
            throw new Error(`Sem MP3 nenhum em audios/albums/${entry.albumSlug}/`);
          }
          let actualTrackNumber = entry.trackNumber;
          let musicUrl = findTrackUrl(tracks, actualTrackNumber);
          if (!musicUrl) {
            const available = extractTrackNumbers(tracks);
            if (available.length === 0) {
              throw new Error(`Sem MP3s identificáveis em audios/albums/${entry.albumSlug}/ (filenames sem padrão NN).`);
            }
            const fallback = closestTrackNumber(available, entry.trackNumber);
            if (!fallback) throw new Error(`Não foi possível escolher fallback para ${entry.albumSlug}.`);
            actualTrackNumber = fallback;
            musicUrl = findTrackUrl(tracks, actualTrackNumber);
          }
          if (!musicUrl) {
            throw new Error(`MP3 ${entry.albumSlug}/faixa ${entry.trackNumber} (e fallbacks) não encontrado.`);
          }

          const rawTitle = getTrackTitle(entry.albumSlug, actualTrackNumber);
          const suggest = runSuggest({
            albumSlug: entry.albumSlug,
            trackNumber: actualTrackNumber,
          }) as Parameters<typeof buildLoranneCaptions>[0];

          const isPlaceholder = /^Faixa\s+\d+$/i.test(rawTitle);
          const firstLine = (suggest.verses?.[0] || "").split("\n")[0].trim();
          const derived = firstLine.slice(0, 50);
          const capitalised = derived
            ? derived.charAt(0).toLocaleUpperCase("pt-PT") + derived.slice(1)
            : "";
          const trackTitle = isPlaceholder && capitalised ? capitalised : rawTitle;

          // suggest-core construiu youtubeTitle/youtubeDescription com "Faixa N"
          // (lê rawTitle directamente). Substituir pelo derived para tudo
          // downstream (header, ytTitle, ytDesc) ficar consistente.
          if (isPlaceholder && trackTitle !== rawTitle) {
            const placeholderRegex = new RegExp(`Faixa\\s+${actualTrackNumber}\\b`, "gi");
            if (suggest.youtubeTitle) {
              suggest.youtubeTitle = suggest.youtubeTitle.replace(placeholderRegex, trackTitle);
            }
            if (suggest.youtubeDescription) {
              suggest.youtubeDescription = suggest.youtubeDescription.replace(placeholderRegex, trackTitle);
            }
          }

          const lang = getTrackLang(entry.albumSlug, actualTrackNumber);

          // Synopsis Claude (cached por sha1 das letras) — falha graciosa.
          let synopsis: string | undefined;
          let synopsisError: string | undefined;
          const fullLyrics = ALL_LYRICS[`${entry.albumSlug}/${actualTrackNumber}`] || "";
          if (fullLyrics) {
            try {
              synopsis = await withTimeout(
                generateLoranneSynopsis({
                  lyrics: fullLyrics, trackTitle, albumTitle, lang,
                }),
                20_000,
                "synopsis Claude",
              );
            } catch (e) {
              synopsisError = e instanceof Error ? e.message : String(e);
            }
          }

          const captions = buildLoranneCaptions(suggest, brand, {
            trackTitle, albumTitle, theme: null, lang, synopsis,
          });
          // Fingerprint visual estável por faixa — hash do trackId determina
          // motion (A/B/C/D), accent (paleta Loranne), velocidade, fase,
          // densidade e direcção. Mesma faixa renderiza sempre com o mesmo
          // fundo, em qualquer semana ou dia.
          const motionSeed = deriveMotionSeed(
            loranneTrackId(entry.albumSlug, actualTrackNumber),
            "loranne",
          );
          const motionVariant = motionSeed.variant;
          const accent = motionSeed.accent;
          const trackLabel = `"${trackTitle}" · ${albumTitle}`;

          const stanzas = getLoranneStanzas(entry.albumSlug, actualTrackNumber);
          const stanzasKinds = getLoranneStanzasWithKind(entry.albumSlug, actualTrackNumber);
          const chorusStanzaIdx = stanzasKinds.length === stanzas.length
            ? detectClipStartStanzaIdx(stanzasKinds)
            : detectClipStartStanzaIdx(stanzas);

          const post: WeeklyPost = {
            id: `loranne-${entry.albumSlug}-f${actualTrackNumber}-w${week}-${day}`,
            brandSlug: "loranne",
            day,
            albumSlug: entry.albumSlug,
            trackNumber: actualTrackNumber,
            trackTitle,
            albumTitle,
            // Versos passam por sanitizeLyricLine — strip [tags], (parens),
            // travessões. Nada de artefactos Suno no ecrã ou no CSV.
            verses: (suggest.verses || []).slice(0, 2).map(sanitizeLyricLine).filter(Boolean),
            syncedLyrics: stanzas,
            chorusStanzaIdx,
            lang,
            synopsis,
            mood,
            musicUrl,
            motionVariant,
            motionSeed,
            accent,
            trackLabel,
            captions,
            renderJobs: {},
            schedule: Object.fromEntries(
              ALL_PLATFORMS.map((p) => [p, scheduleFor(year, week, day, brand.hoursByPlatform[p])]),
            ) as WeeklyPost["schedule"],
            videoUrl: null,
            thumbnailUrl: null,
            jobId: null,
            status: "planned",
          };
          return { post, day, synopsisError };
        } catch (e) {
          return {
            post: null,
            day,
            error: e instanceof Error ? e.message : String(e),
            postId: `loranne-${entry.albumSlug}-f${entry.trackNumber}-${day}`,
          };
        }
      }));

      const posts: WeeklyPost[] = [];
      for (const r of results) {
        if (r.post) {
          posts.push(r.post);
          if ("synopsisError" in r && r.synopsisError) {
            errors.push({
              brand: "loranne",
              postId: r.post.id,
              message: `Synopsis Claude falhou (uso template): ${r.synopsisError.slice(0, 200)}`,
            });
          }
        } else if ("error" in r && r.error) {
          errors.push({
            brand: "loranne",
            postId: r.postId || `loranne-${r.day}`,
            message: r.error,
          });
        }
      }

      const plan: WeeklyPlan = {
        year, week, brand: "loranne",
        generatedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        posts,
      };
      await savePlan(plan);
      plans.loranne = plan;
    }

    // ─── Ancient Ground ────────────────────────────────────────────────
    if (brands.includes("ancient-ground")) {
      const brand = BRANDS["ancient-ground"];
      const agTracks = await listAlbumTracks("ancient-ground");

      // Histórico de 6 semanas em uma só leitura: contos recentes (anti-
      // repetição no system prompt) + contagem de temas (alimenta os pesos
      // inverso-frequência do picker generativo). Best-effort.
      const agHistory = await loadAGHistory(year, week, {
        weeksBack: 6,
        maxStories: 12,
      });
      const recentAGStories = agHistory.stories;

      // Substitui AG_ROTATION (40 hardcoded) por gerador: 3 temas por slot
      // sampleados sem reposição de RAIZES_TEMAS com pesos 1/(1+count). Os
      // 3 slots da semana partilham o estado para não dar dois "anciao"
      // na mesma semana. Determinístico por (year, week, history).
      const agSlotEntries = pickWeekAG(year, week, agHistory.temaCounts, brand.publishDays.length);

      const dayEntries = brand.publishDays.map((day, slotIdx) => ({
        day, slotIdx, entry: agSlotEntries[slotIdx],
      }));

      const results = await Promise.all(dayEntries.map(async ({ day, slotIdx, entry }) => {
        try {
          // suggest-ag e story em paralelo — ambos batem em Claude e são
          // independentes um do outro.
          const [suggestRaw, storyResult] = await Promise.all([
            runSuggestAG({
              temas: [...entry.temas],
              trackNumber: entry.trackNumber,
            }),
            generateAGStory({
              label: entry.label,
              temas: entry.temas,
              trackNumber: entry.trackNumber,
              recentStories: recentAGStories,
            }).catch((storyErr) => {
              const msg = storyErr instanceof Error ? storyErr.message : String(storyErr);
              return { _error: msg } as const;
            }),
          ]);
          const suggest = suggestRaw as Parameters<typeof buildAGCaptions>[0];

          let actualAgTrack = entry.trackNumber;
          let musicUrl = findTrackUrl(agTracks, actualAgTrack);
          if (!musicUrl) {
            const available = extractTrackNumbers(agTracks);
            if (available.length === 0) {
              throw new Error(`Sem MP3s identificáveis em audios/albums/ancient-ground/.`);
            }
            const fallback = closestTrackNumber(available, entry.trackNumber);
            if (!fallback) throw new Error(`Não foi possível escolher fallback AG.`);
            actualAgTrack = fallback;
            musicUrl = findTrackUrl(agTracks, actualAgTrack);
          }
          if (!musicUrl) {
            throw new Error(`MP3 ancient-ground/faixa ${entry.trackNumber} (e fallbacks) não encontrado.`);
          }

          const captions = buildAGCaptions(suggest, brand, {
            label: entry.label, trackNumber: actualAgTrack, temas: entry.temas,
          });
          // Fingerprint visual estável por faixa AG — hash (temas+trackNumber)
          // determina motion, accent, velocidade, fase, densidade e direcção.
          // O mesmo triplete-tema com a mesma faixa renderiza sempre com o
          // mesmo fundo.
          const motionSeed = deriveMotionSeed(
            agTrackId(entry.temas, actualAgTrack),
            "ancient-ground",
          );
          const motionVariant = motionSeed.variant;
          const agAccent = motionSeed.accent;
          const trackLabel = `Ancient Ground · ${entry.label}`;

          let storyChapters: string[] | undefined;
          let storyTitle: string | undefined;
          let storyError: string | undefined;
          if ("_error" in storyResult) {
            storyError = storyResult._error;
          } else {
            storyChapters = storyResult.chapters;
            storyTitle = storyResult.title;
          }

          // fullSchedule — AG fulls publicam em dias diferentes do clip.
          // Mapeamento: posição N do publishDays alinha com posição N do
          // publishDaysFull (1º clip Ter ↔ 1º full Seg, etc.).
          const fullDays = brand.publishDaysFull || brand.publishDays;
          const fullDay = fullDays[slotIdx] ?? day;
          const fullSchedule = Object.fromEntries(
            ALL_PLATFORMS.map((p) => [p, scheduleFor(year, week, fullDay, brand.hoursByPlatform[p])]),
          ) as WeeklyPost["schedule"];

          const post: WeeklyPost = {
            id: `ag-${entry.temas.join("-")}-w${week}-${day}`,
            brandSlug: "ancient-ground",
            day,
            label: entry.label,
            trackNumber: actualAgTrack,
            temas: [...entry.temas],
            verses: (suggest.versos || []).slice(0, 2).map(sanitizeLyricLine).filter(Boolean),
            storyChapters: storyChapters?.map(sanitizeLyricLine).filter(Boolean),
            storyTitle,
            renderJobs: {},
            musicUrl,
            motionVariant,
            motionSeed,
            accent: agAccent,
            trackLabel,
            captions,
            schedule: Object.fromEntries(
              ALL_PLATFORMS.map((p) => [p, scheduleFor(year, week, day, brand.hoursByPlatform[p])]),
            ) as WeeklyPost["schedule"],
            fullSchedule,
            videoUrl: null,
            thumbnailUrl: null,
            jobId: null,
            status: "planned",
          };
          return { post, day, storyError };
        } catch (e) {
          return {
            post: null,
            day,
            error: e instanceof Error ? e.message : String(e),
          };
        }
      }));

      const posts: WeeklyPost[] = [];
      for (const r of results) {
        if (r.post) {
          posts.push(r.post);
          if ("storyError" in r && r.storyError) {
            errors.push({
              brand: "ancient-ground",
              postId: r.post.id,
              message: `Story Claude falhou (full sem conto): ${r.storyError.slice(0, 200)}`,
            });
          }
        } else if ("error" in r && r.error) {
          errors.push({
            brand: "ancient-ground",
            postId: `ag-w${week}-${r.day}`,
            message: r.error,
          });
        }
      }

      const plan: WeeklyPlan = {
        year, week, brand: "ancient-ground",
        generatedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        posts,
      };
      await savePlan(plan);
      plans["ancient-ground"] = plan;
    }

    return NextResponse.json({
      plans,
      errors,
      loranneSkippedAlbums,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ erro: msg }, { status: 500 });
  }
}
