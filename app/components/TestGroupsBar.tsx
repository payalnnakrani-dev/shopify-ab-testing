import { useState } from "react";

export const GROUP_COLORS = ["#2563eb", "#059669", "#d97706", "#7c3aed", "#dc2626"];
export const MAX_GROUPS = 5;

export interface Group {
  key: string;
  name: string;
  isControl: boolean;
  weight: number;
}

interface Props {
  groups: Group[];
  onAdd: () => void;
  onRemove: (key: string) => void;
  onRename: (key: string, name: string) => void;
}

/** Interactive group blocks + bottom segmented color bar. */
export function TestGroupsBar({ groups, onAdd, onRemove, onRename }: Props) {
  return (
    <div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: `repeat(${groups.length + (groups.length < MAX_GROUPS ? 1 : 0)}, minmax(0, 1fr))`,
          gap: 10,
        }}
      >
        {groups.map((g, i) => (
          <GroupBlock
            key={g.key}
            color={GROUP_COLORS[i % GROUP_COLORS.length]}
            group={g}
            canRemove={!g.isControl && groups.length > 2}
            onRemove={() => onRemove(g.key)}
            onRename={(name) => onRename(g.key, name)}
          />
        ))}
        {groups.length < MAX_GROUPS ? (
          <button
            type="button"
            onClick={onAdd}
            style={{
              border: "2px dashed var(--p-color-border)",
              background: "transparent",
              borderRadius: 10,
              minHeight: 110,
              fontSize: 28,
              color: "var(--p-color-text-subdued)",
              cursor: "pointer",
            }}
            aria-label="Add test group"
          >
            +
          </button>
        ) : null}
      </div>

      <SegmentBar groups={groups} />
    </div>
  );
}

function GroupBlock({
  color,
  group,
  canRemove,
  onRemove,
  onRename,
}: {
  color: string;
  group: Group;
  canRemove: boolean;
  onRemove: () => void;
  onRename: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(group.name);
  return (
    <div
      style={{
        background: color,
        color: "white",
        borderRadius: 10,
        padding: "14px 14px 12px",
        position: "relative",
        minHeight: 110,
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
      }}
    >
      {canRemove ? (
        <button
          type="button"
          onClick={onRemove}
          aria-label="Remove group"
          style={{
            position: "absolute",
            top: 6,
            right: 6,
            background: "rgba(255,255,255,0.18)",
            border: "none",
            color: "white",
            borderRadius: "50%",
            width: 22,
            height: 22,
            cursor: "pointer",
            fontSize: 13,
            lineHeight: 1,
          }}
        >
          ×
        </button>
      ) : null}
      <div style={{ fontSize: 22, fontWeight: 700 }}>{group.weight}%</div>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        {editing ? (
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              setEditing(false);
              if (draft.trim()) onRename(draft.trim());
              else setDraft(group.name);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                (e.target as HTMLInputElement).blur();
              }
              if (e.key === "Escape") {
                setDraft(group.name);
                setEditing(false);
              }
            }}
            style={{
              background: "rgba(255,255,255,0.15)",
              border: "none",
              color: "white",
              padding: "2px 6px",
              borderRadius: 4,
              fontSize: 13,
              width: "100%",
              outline: "none",
            }}
          />
        ) : (
          <>
            <span style={{ fontSize: 13, fontWeight: 500 }}>{group.name}</span>
            <button
              type="button"
              onClick={() => {
                setDraft(group.name);
                setEditing(true);
              }}
              aria-label="Rename"
              style={{
                background: "none",
                border: "none",
                color: "rgba(255,255,255,0.85)",
                cursor: "pointer",
                padding: 0,
                fontSize: 12,
              }}
            >
              ✎
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function SegmentBar({ groups }: { groups: Group[] }) {
  const segments = groups.map((g, i) => ({
    color: GROUP_COLORS[i % GROUP_COLORS.length],
    weight: g.weight,
  }));
  return (
    <div style={{ marginTop: 22, position: "relative", height: 20 }}>
      <div
        style={{
          display: "flex",
          height: 6,
          borderRadius: 999,
          overflow: "hidden",
          background: "var(--p-color-bg-fill-tertiary)",
        }}
      >
        {segments.map((s, i) => (
          <div
            key={i}
            style={{ background: s.color, width: `${s.weight}%` }}
            title={`${s.weight}%`}
          />
        ))}
      </div>
      {/* dots at each boundary */}
      {segments.slice(0, -1).map((s, i) => {
        const left = segments
          .slice(0, i + 1)
          .reduce((a, b) => a + b.weight, 0);
        return (
          <div
            key={`d${i}`}
            style={{
              position: "absolute",
              left: `calc(${left}% - 6px)`,
              top: 0,
              width: 12,
              height: 12,
              borderRadius: "50%",
              background: s.color,
              border: "2px solid white",
              boxShadow: "0 0 0 1px rgba(0,0,0,0.08)",
            }}
          />
        );
      })}
    </div>
  );
}
