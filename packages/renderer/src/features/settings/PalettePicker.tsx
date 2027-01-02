import type { ColorPalette } from '@tiny-bunny/shared-contract';
import { Check } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { palettes } from '@/lib/palette';

interface Props {
  palette: ColorPalette;
  onSelect: (palette: ColorPalette) => void;
}

const presets = [
  ...Object.keys(palettes),
  'custom',
] as ColorPalette['preset'][];

export function PalettePicker({ palette, onSelect }: Props) {
  return (
    <fieldset className="mt-5 min-w-0">
      <legend className="mb-2 text-sm font-semibold">主题配色</legend>
      <div className="grid grid-cols-3 gap-1 rounded-xl bg-card p-2">
        {presets.map((preset) => {
          const selected = preset === palette.preset;
          const custom = preset === 'custom';
          const color = custom ? palette.accent : palettes[preset].accent;
          const swatchStyle = { backgroundColor: color };
          return (
            <Button
              variant="ghost"
              type="button"
              key={preset}
              aria-pressed={selected}
              data-testid={`palette-${preset}`}
              onClick={() => onSelect({ ...palette, preset })}
              className="flex h-auto cursor-pointer flex-col items-center gap-1 rounded-lg py-2 text-sm text-muted-foreground hover:bg-muted aria-pressed:bg-muted aria-pressed:font-semibold aria-pressed:text-foreground"
            >
              <span
                className="grid size-6 place-items-center rounded-full border border-border"
                style={swatchStyle}
              >
                {selected && (
                  <Check
                    aria-hidden
                    className="size-4 rounded-full bg-background p-0.5 text-foreground"
                  />
                )}
              </span>
              {custom ? '自定义' : palettes[preset].label}
            </Button>
          );
        })}
      </div>
      {palette.preset === 'custom' && (
        <CustomColors
          key={`${palette.background}-${palette.accent}`}
          palette={palette}
          onSelect={onSelect}
        />
      )}
    </fieldset>
  );
}

function CustomColors({ palette, onSelect }: Props) {
  const [draft, setDraft] = useState(palette);
  return (
    <div className="mt-2 rounded-xl bg-card p-3">
      <div className="flex flex-wrap items-center gap-3">
        {(['accent', 'background'] as const).map((key) => (
          <label key={key} className="flex items-center gap-2 text-sm">
            {key === 'accent' ? '强调色' : '背景色调'}
            <input
              type="color"
              className="size-8 cursor-pointer"
              value={draft[key]}
              onChange={(event) =>
                setDraft({ ...draft, [key]: event.target.value })
              }
            />
          </label>
        ))}
        <Button
          size="sm"
          className="ml-auto"
          disabled={
            draft.accent === palette.accent &&
            draft.background === palette.background
          }
          onClick={() => onSelect(draft)}
        >
          应用配色
        </Button>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        按所选色调自动调整明暗，保持文字清晰。
      </p>
    </div>
  );
}
