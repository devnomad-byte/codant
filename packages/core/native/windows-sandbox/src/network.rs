//! One ingress belongs to one original daemon NetworkAccess owner.
use anyhow::{Result,ensure};
use serde::Deserialize;
use std::{io::{BufRead,Read,Write},net::{TcpListener,TcpStream,Shutdown},path::PathBuf,sync::{Arc,atomic::{AtomicBool,Ordering}},thread,time::Duration};
#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
struct Input{version:u8,data_directory:PathBuf,owner_id:String,policy_id:String,upstream_port:u16,route_sid:String}
fn pump(mut from:TcpStream,mut to:TcpStream,live:Arc<AtomicBool>)->std::io::Result<()> {
 let mut buffer=[0u8;32768];
 while live.load(Ordering::Acquire){
  let count=match from.read(&mut buffer){Ok(0)=>break,Ok(n)=>n,Err(e) if matches!(e.kind(),std::io::ErrorKind::TimedOut|std::io::ErrorKind::WouldBlock)=>continue,Err(e)=>return Err(e)};
  let mut offset=0;
  while offset<count&&live.load(Ordering::Acquire){match to.write(&buffer[offset..count]){Ok(0)=>return Err(std::io::Error::other("ingress stream closed")),Ok(n)=>offset+=n,Err(e) if matches!(e.kind(),std::io::ErrorKind::TimedOut|std::io::ErrorKind::WouldBlock)=>{},Err(e)=>return Err(e)}}
 }
 let _=to.shutdown(Shutdown::Write);Ok(())
}
pub fn run()->Result<()> {
 let mut first=String::new();let mut stdin=std::io::BufReader::new(std::io::stdin());
 std::io::Read::take(&mut stdin,4097).read_line(&mut first)?;ensure!(first.len()<=4096&&first.ends_with('\n'),"invalid ingress control record");
 let input:Input=serde_json::from_str(&first)?;
 ensure!(input.version==1&&input.upstream_port>0&&input.owner_id.len()<=128&&input.policy_id.len()<=128,"invalid ingress identity");
 let _sid=crate::token::LocalSid::from_string(&input.route_sid)?;
 let installation=crate::identity::load(&input.data_directory)?;crate::wfp::verify(&installation)?;
 ensure!(input.upstream_port!=installation.port,"ingress cannot route to itself");
 let listener=TcpListener::bind((std::net::Ipv4Addr::LOCALHOST,installation.port))?;listener.set_nonblocking(true)?;
 let live=Arc::new(AtomicBool::new(true));let control=Arc::clone(&live);
 thread::spawn(move||{let mut byte=[0u8;1];let _=stdin.read(&mut byte);control.store(false,Ordering::Release);});
 println!("{}",serde_json::json!({"version":1,"type":"network-ready","ownerId":input.owner_id,"policyId":input.policy_id,"port":installation.port}));std::io::stdout().flush()?;
 let mut workers:Vec<thread::JoinHandle<()>>=Vec::new();
 while live.load(Ordering::Acquire){
  for i in (0..workers.len()).rev(){if workers[i].is_finished(){let task=workers.swap_remove(i);let _=task.join();}}
  let client=match listener.accept(){Ok((stream,_))=>stream,Err(e) if e.kind()==std::io::ErrorKind::WouldBlock=>{thread::sleep(Duration::from_millis(5));continue},Err(e)=>return Err(e.into())};
  if workers.len()>=128 {drop(client);continue}
  let sids=crate::tcp_attribution::restricting_sids_for_tcp_connection(client.local_addr()?,client.peer_addr()?);
  if !sids.is_ok_and(|s|s.iter().any(|sid|sid==&input.route_sid)){drop(client);continue}
  // This exact local port is owned by the host's original NetworkAccess instance.
  let upstream=match TcpStream::connect_timeout(&std::net::SocketAddr::from(([127,0,0,1],input.upstream_port)),Duration::from_secs(1)){Ok(s)=>s,Err(_)=>{drop(client);continue}};
  for stream in [&client,&upstream]{stream.set_read_timeout(Some(Duration::from_millis(200)))?;stream.set_write_timeout(Some(Duration::from_millis(200)))?;}
  let a=client.try_clone()?;let b=upstream.try_clone()?;let active=Arc::clone(&live);
  workers.push(thread::spawn(move||{let left=Arc::clone(&active);let forward=thread::spawn(move||{let _=pump(a,upstream,left);});let _=pump(b,client,active);let _=forward.join();}));
 }
 drop(listener);for worker in workers{ensure!(worker.join().is_ok(),"ingress worker close unconfirmed")};Ok(())
}
