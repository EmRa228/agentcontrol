export async function batch<T,R>(items:T[], task:(item:T)=>Promise<R>, limit=3):Promise<R[]> {
  const result:R[]=[];
  let next=0;
  await Promise.all(Array.from({length: Math.min(items.length,limit)},async()=>{
    while(next<items.length){const i=next++;result[i]=await task(items[i]);}
  }));
  return result;
}
