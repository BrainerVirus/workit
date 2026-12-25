// The catch-up as Claude Code draws it: the band above the prompt, big or in one
// row, and the pane with all of it. In the host's own colors.
import type { ElementTable } from "claude-code";

import { elsewhereIn, linesIn, linkOf, smallLine, type BandData, type Item } from "./catch-up-view";

type Elements = Pick<ElementTable, "Box" | "Text" | "Button" | "Link">;
export const CATCH_UP = "workit-catch-up";

const SIGNS: Record<Item["sign"], { mark: string; color?: string }> = {
  open: { mark: "○", color: "warning" },
  work: { mark: "◐" },
  run: { mark: "●" },
  done: { mark: "✓", color: "success" },
  bad: { mark: "✗", color: "error" },
  none: { mark: " " },
};
const signOf = ({ sign }: Item) => SIGNS[sign] ?? SIGNS.open;

type Props = {
  ui: Elements;
  data: BandData;
  rows: number;
  columns: number;
  onSmall: () => void;
  onAll: () => Promise<unknown>;
};

export const bigBand = ({ ui, data, rows, columns, onSmall, onAll }: Props) => {
  const { Box, Text, Button } = ui;
  const others = elsewhereIn(data.tabs);
  const { lines, rest } = linesIn(data.tabs, others ? rows - 1 : rows);
  const more = `  ${data.words.more.replace("{count}", String(rest))}`;
  const command = `/${CATCH_UP}`;
  // Two gaps, and the brackets of the button.
  const isWide = more.length + data.words.all.length + command.length + 8 <= columns;
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" columnGap={2}>
        <Text bold wrap="truncate-end">
          {data.title}
        </Text>
        <Box flexShrink={0}>
          <Button key="small" label={data.words.small} autoFocus onPress={onSmall} />
        </Box>
      </Box>
      {lines.map((line) =>
        "head" in line ? (
          <Text wrap="truncate-end">
            <Text bold>{line.head.name}</Text>
            <Text dimColor> {line.head.count}</Text>
          </Text>
        ) : (
          <Text wrap="truncate-end" dimColor={line.item.sign === "none"}>
            {"  "}
            <Text color={signOf(line.item).color}>{signOf(line.item).mark}</Text> {line.item.text}
            <Text dimColor>
              {[line.item.meta, line.item.note].flatMap((each) => (each ? [` · ${each}`] : []))}
            </Text>
          </Text>
        ),
      )}
      {rest > 0 && (
        <Box flexDirection="row" columnGap={2}>
          <Text dimColor wrap="truncate-end">
            {more}
          </Text>
          <Box flexShrink={0}>
            <Button key="all" label={data.words.all} onPress={onAll} />
          </Box>
          {isWide && <Text dimColor>{command}</Text>}
        </Box>
      )}
      {others && (
        <Text dimColor wrap="truncate-end">
          {others}
        </Text>
      )}
    </Box>
  );
};

export const smallBand = ({
  ui: { Box, Text, Button },
  data,
  onOpen,
}: Pick<Props, "ui" | "data"> & { onOpen: () => void }) => (
  <Box flexDirection="row" columnGap={2}>
    <Text dimColor wrap="truncate-end">
      {smallLine(data)}
    </Text>
    <Box flexShrink={0}>
      <Button key="open" label={data.words.open} autoFocus onPress={onOpen} />
    </Box>
  </Box>
);

/** The host scrolls it. */
export const wholeCatchUp = ({ ui: { Box, Text, Link }, data }: Pick<Props, "ui" | "data">) => (
  <Box flexDirection="column">
    <Text bold>{data.title}</Text>
    {data.tabs.map((tab) => (
      <Box flexDirection="column" marginTop={1}>
        <Text>
          <Text bold>{tab.name}</Text>
          <Text dimColor> {tab.count}</Text>
        </Text>
        {tab.items.length === 0 && <Text dimColor>{`  ${tab.none}`}</Text>}
        {tab.items.map((item) => {
          const link = linkOf(item, data.hosts);
          return (
            <Box flexDirection="row" columnGap={1} paddingLeft={2}>
              <Text color={signOf(item).color}>{signOf(item).mark}</Text>
              <Box flexDirection="column">
                <Text>
                  {item.text}
                  {item.meta ? <Text dimColor> · {item.meta}</Text> : ""}
                  {link ? " " : ""}
                  {link ? <Link href={link.url} label={link.label} /> : ""}
                </Text>
                {item.note ? <Text dimColor>{item.note}</Text> : ""}
              </Box>
            </Box>
          );
        })}
      </Box>
    ))}
  </Box>
);
