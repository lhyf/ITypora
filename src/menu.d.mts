export type Item = { id?: string; label?: string; enabled?: boolean; role?: string; accelerator?: string; submenu?: Item[] };
export function menuTemplate(themes: {id:string;name:string}[],recent:string[],view:Record<string,boolean|string>,mac:boolean):Item[];
