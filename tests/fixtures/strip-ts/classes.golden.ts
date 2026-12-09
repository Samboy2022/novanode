// AC1: class syntax — modifiers, fields, overloads, abstract members, implements, index signatures.
                 
                 
 
export          class Base                                                      {
                         
                  id         = 1;
            name         ;
          static count         = 0;
                      
  value    ;
                          
                                  
           toString()         {
    return `Base(${this.id})`;
  }
                 
  area(scale         )         {
    return (scale ?? 1) * 0;
  }
  get label()         {
    return this.name ?? '';
  }
  set label(v        ) {
    this.name = v;
  }
  static create                  (            v   )    {
    return v;
  }
  *[Symbol.iterator]()              {}
}
export class Square extends Base                {
  sides = 4;
  handler = (e       )       => {
    void e;
  };
  kind()         {
    return 'square';
  }
}
