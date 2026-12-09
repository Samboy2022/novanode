// AC4: TSX — typed props, generic component, automatic JSX runtime.
import { useState } from 'react';
interface Props {
  title: string;
  items?: string[];
}
export function List<T extends string>({ title, items = [] }: Props): JSX.Element {
  const [open, setOpen] = useState<boolean>(false);
  return (
    <section className="list" onClick={(e: MouseEvent) => setOpen(!open)}>
      <h1>{title as string}</h1>
      {open && items.map((item: string) => <li key={item}>{item}</li>)}
    </section>
  );
}
