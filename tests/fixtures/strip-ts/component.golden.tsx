// AC4: TSX — typed props, generic component, automatic JSX runtime.
import { useState } from 'react';
                 
                
                   
 
export function List                  ({ title, items = [] }       )              {
  const [open, setOpen] = useState         (false);
  return (
    <section className="list" onClick={(e            ) => setOpen(!open)}>
      <h1>{title          }</h1>
      {open && items.map((item        ) => <li key={item}>{item}</li>)}
    </section>
  );
}
