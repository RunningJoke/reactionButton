import { useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { AlertTriangle, BookLock, ChevronRight, CircleAlert, FileUp, FolderHeart, Loader, MoreVertical, Package, Plus } from "lucide-react";
import { PodIcon } from "../components/PodIcon";
import { LedRing } from "../components/LedRing";
import { useExpertMode } from "../editor/expertMode";
import { storyOf } from "@reactpod/program-model";
import { buildCatalog, type CatalogEntry } from "../programs/catalog";
import { NewProgramModal, useTakenPaths } from "../programs/actions";
import { olderPodNeeds, podsNeeded, summaryOf } from "../programs/requirements";
import { SetArchiveButtons } from "../programs/SetArchiveButtons";
import { editorUrl, gameUrl, podProgramFormat, useProgramSource, validateOptionsOf, viewUrl, type ProgramSource, type SourceId } from "../programs/sources";
import { parseProgramText, useWorkspace } from "../store/workspace";
import { usePodSession } from "../pod/session";
import page from "./Page.module.css";
import styles from "./ProgramsPage.module.css";

export function ProgramsPage() {
  const { t } = useTranslation();
  const pod = useProgramSource("pod");
  const shipped = useProgramSource("shipped");
  const loading = usePodSession((s) => s.loading);
  const podCatalog = useCatalog(pod);
  const shippedCatalog = useCatalog(shipped);
  // the library is the same on every pod of a set; prefer the pod's copy when connected
  const local = useProgramSource("local");
  const localCatalog = useCatalog(local);
  const docs = useWorkspace((s) => s.programs);
  const idByPath = useMemo(() => new Map(docs.map((d) => [d.path, d])), [docs]);
  const [creating, setCreating] = useState(false);
  const library = pod.available && podCatalog.library.length > 0 ? { entries: podCatalog.library, source: "pod" as const } : { entries: shippedCatalog.library, source: "shipped" as const };

  return (
    <div className={`${page.page} ${page.withFab}`}>
      <section className={`${page.section} ${styles.flat}`}>
        <div className={styles.sectionHeader}>
          <h2 className={styles.heading}>
            <FolderHeart size={16} aria-hidden /> {t("programs.mine")}
          </h2>
          {/* rare actions stay out of the way (v2): a disclosure, no menu component needed */}
          <details className={styles.more}>
            <summary aria-label={t("game.more")} title={t("game.more")}>
              <MoreVertical size={22} aria-hidden />
            </summary>
            <div className={styles.moreMenu}>
              <ImportButton />
              <SetArchiveButtons className={styles.textButton} errorClassName={styles.importError} />
            </div>
          </details>
        </div>
        {localCatalog.programs.length === 0 ? (
          <p className={page.muted}>{t("programs.mineEmpty")}</p>
        ) : (
          <EntryList
            entries={localCatalog.programs}
            source="local"
            href={(e) => gameUrl({ id: idByPath.get(e.path)!.id })}
            problem={(e) => (pod.available && !loading && pod.files[e.path] === undefined ? t("game.status.notOnPods") : null)}
          />
        )}
      </section>

      {pod.available ? (
        <section className={`${page.section} ${styles.flat}`}>
          <h2 className={styles.heading}>
            <PodIcon size={16} aria-hidden /> {t("programs.onPod")}
          </h2>
          {loading && (
            <p className={styles.loading}>
              <Loader size={16} aria-hidden className={styles.spin} /> {t("programs.reading", loading)}
            </p>
          )}
          {podCatalog.missing.map((path) => (
            <p key={path} className={styles.missing}>
              <AlertTriangle size={16} aria-hidden /> {t("programs.missingInMenu", { path })}
            </p>
          ))}
          <EntryList entries={podCatalog.programs} source="pod" />
        </section>
      ) : (
        <p className={styles.connectHint}>
          <PodIcon size={16} aria-hidden /> <Link to="/set">{t("programs.connectHint")}</Link>
        </p>
      )}

      <section className={`${page.section} ${styles.flat}`}>
        <h2 className={styles.heading}>
          <Package size={16} aria-hidden /> {t("programs.shipped")}
        </h2>
        <EntryList entries={shippedCatalog.programs} source="shipped" />
      </section>

      <section className={`${page.section} ${styles.flat}`}>
        <h2 className={styles.heading}>
          <BookLock size={16} aria-hidden /> {t("programs.library")}
        </h2>
        <p className={page.muted}>{t("programs.libraryHint")}</p>
        <EntryList entries={library.entries} source={library.source} />
      </section>

      <button className={styles.fab} onClick={() => setCreating(true)}>
        <Plus size={22} aria-hidden /> {t("programs.new")}
      </button>
      <NewProgramModal open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}

/** Imports a program file (.json) as a new local program. */
function ImportButton() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const input = useRef<HTMLInputElement>(null);
  const add = useWorkspace((s) => s.add);
  const taken = useTakenPaths();
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button className={styles.textButton} onClick={() => input.current?.click()}>
        <FileUp size={16} aria-hidden /> {t("programs.import")}
      </button>
      <input
        ref={input}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          try {
            const json = parseProgramText(await file.text());
            const doc = await add(json, "local", { taken });
            setError(null);
            navigate(editorUrl(doc.id));
          } catch {
            setError(t("programs.importFailed", { file: file.name }));
          }
        }}
      />
      {error && (
        <p className={styles.importError} role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function useCatalog(source: ProgramSource) {
  return useMemo(
    () => buildCatalog(Object.keys(source.files), source.read, validateOptionsOf(source)),
    [source.files, source.read, source.supportedTypes, source.programFormat],
  );
}

type ListProps = {
  entries: CatalogEntry[];
  source: SourceId;
  /** link target (default: the read-only view) */
  href?: (entry: CatalogEntry) => string;
  /** a problem in words (chips are for problems only, DESIGN.md) */
  problem?: (entry: CatalogEntry) => string | null;
};

/** One line about a game: the first sentence of its story in the app's language, else of its description (#147 E1). */
function lineOf(entry: CatalogEntry, lang: string): string | undefined {
  return summaryOf(storyOf({ story: entry.story }, lang)) ?? summaryOf(entry.description);
}

function EntryList({ entries, source, href, problem }: ListProps) {
  const { t, i18n } = useTranslation();
  const [expert] = useExpertMode();
  const podFormat = usePodSession((s) => (s.state === "connected" ? podProgramFormat(s.info) : undefined));
  if (entries.length === 0) return <p className={page.muted}>{t("programs.none")}</p>;
  return (
    <ul className={styles.list}>
      {entries.map((entry) => (
        <li key={entry.path} className={styles.row}>
          <Link to={href ? href(entry) : viewUrl(source, entry.path)} className={styles.entry}>
            {entry.kind === "program" ? (
              <LedRing
                groups={entry.menu}
                size={56}
                title={String(entry.peripherals + 1)}
                label={`${t("programs.menuPattern")} · ${t("programs.pods", { count: entry.peripherals + 1 })}`}
              />
            ) : (
              <span className={styles.fragmentIcon}>
                <BookLock size={20} aria-hidden />
              </span>
            )}
            <span className={styles.text}>
              <span className={styles.name}>{entry.name}</span>
              {lineOf(entry, i18n.language) && <span className={styles.description}>{lineOf(entry, i18n.language)}</span>}
              {entry.kind === "program" && <span className={styles.meta}>{podsNeeded(entry.peripherals, t)}</span>}
              {expert && (
                <span className={styles.meta}>
                  <span>{t("programs.blocks", { count: entry.blocks })}</span>
                  <span className={styles.path}>{entry.path}</span>
                </span>
              )}
              {problem?.(entry) && (
                <span className={styles.chip} data-level="warn">
                  {problem(entry)}
                </span>
              )}
              {source === "pod" && !entry.inMenu && entry.kind === "program" && (
                <span className={styles.chip} data-level="warn">
                  {t("programs.notInMenu")}
                </span>
              )}
              <Problems entry={entry} podFormat={podFormat} />
            </span>
            <ChevronRight size={18} aria-hidden className={styles.chevron} />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** Chips for problems only: the connected pod is too old for the game, or the game has errors. */
function Problems({ entry, podFormat }: { entry: CatalogEntry; podFormat: number | undefined }) {
  const { t } = useTranslation();
  const errors = entry.issues.filter((i) => i.severity === "error").length;
  const firmware = olderPodNeeds(entry, podFormat);
  if (!firmware && errors === 0) return null;
  return (
    <span className={styles.chips}>
      {firmware && (
        <span className={styles.chip} data-level="warn">
          <AlertTriangle size={14} aria-hidden /> {t("programs.needsPod", { firmware })}
        </span>
      )}
      {errors > 0 && (
        <span className={styles.chip} data-level="error">
          <CircleAlert size={14} aria-hidden /> {t("programs.errors", { count: errors })}
        </span>
      )}
    </span>
  );
}
