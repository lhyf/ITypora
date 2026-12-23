export function compileTheme(file:string,io:{
  load(target:string):Promise<string>;
  resolve(reference:string,from:string):Promise<string>;
  embed(reference:string,from:string):Promise<string>;
}):Promise<{css:string;warnings:string[]}>;
