import { envelope } from '@reconplus/contracts/index.js'

/** @typedef {{topic:string,partition:number,message:{value:Buffer|null,key:Buffer|null,offset:string}}} Delivery */
/** @typedef {import('@reconplus/contracts/index.js').Event} Event */
/** @typedef {{topic:string,partition:number,offset:string}} Offset */

/** Confluent's manual batch API stores only explicitly resolved offsets.
 * Drain in partition order and coalesce commits across assigned partitions.
 * A crash before flush redelivers durable work through the same inbox.
 * @param {{commitOffsets:()=>Promise<unknown>}} consumer
 * @param {(delivery:Delivery)=>Promise<void>} persist
 * @param {(error:unknown)=>void} onFailure */
export function durableBatches(consumer, persist, onFailure) {
  let failed = false,
    dirty = false
  function stop(/** @type {unknown} */ error) {
    if (!failed) onFailure(error)
    failed = true
    throw error
  }
  return {
    /** @param {{batch:{topic:string,partition:number,messages:Delivery['message'][]},isStale:()=>boolean,resolveOffset:(offset:string)=>void}} payload */
    async eachBatch({ batch, isStale, resolveOffset }) {
      const { topic, partition, messages } = batch
      for (const message of messages) {
        if (failed) throw Error('Consumer requires restart')
        if (isStale()) return
        try {
          await persist({ topic, partition, message })
          if (isStale() || failed) return
          resolveOffset(message.offset)
          dirty = true
        } catch (error) {
          stop(error)
        }
      }
    },
    // Called sequentially by the worker. Mark clean before awaiting so
    // completions during the commit always schedule another flush.
    async flush() {
      if (!dirty || failed) return
      dirty = false
      try {
        await consumer.commitOffsets()
      } catch (error) {
        stop(error)
      }
    },
  }
}

/** Inject a connected Confluent KafkaJS producer configured for all acknowledgments.
 * @param {{send:(batch:{topic:string,messages:{key:string,value:string}[]})=>Promise<unknown>}} producer */
export function publisher(producer) {
  const send = batchPublisher(producer)
  return (/** @type {{topic:string,key:string,event:Event}} */ record) =>
    send([record])
}
/** @param {{send:(batch:{topic:string,messages:{key:string,value:string}[]})=>Promise<unknown>}} producer */
export function batchPublisher(producer) {
  return async (
    /** @type {{topic:string,key:string,event:Event}[]} */ records,
  ) => {
    /** @type {Map<string,{key:string,value:string}[]>} */
    const groups = new Map()
    for (const { topic, key, event } of records) {
      if (!key || !topic) throw new TypeError('Missing Kafka routing')
      const messages = groups.get(topic) ?? []
      messages.push({ key, value: JSON.stringify(envelope.parse(event)) })
      groups.set(topic, messages)
    }
    for (const [topic, messages] of groups)
      await producer.send({ topic, messages })
  }
}

/** Consumer must be configured with autoCommit:false. Fail closed on any
 * unhandled delivery until the caller reconnects with a fresh handler.
 * @param {{commitOffsets:(offsets:Offset[])=>Promise<unknown>}} consumer
 * @param {(event:Event,delivery:Delivery)=>Promise<void>} persist
 * @param {(error:unknown,delivery:Delivery)=>void} onFailure */
export function subscriber(consumer, persist, onFailure) {
  return rawSubscriber(
    consumer,
    async (delivery) => {
      const { value } = delivery.message
      if (!value) throw new TypeError('Missing event')
      const event = envelope.parse(
        JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(value)),
      )
      await persist(event, delivery)
    },
    onFailure,
  )
}

/** Hand bytes to a consumer which owns durable quarantine before acknowledgment.
 * @param {{commitOffsets:(offsets:Offset[])=>Promise<unknown>}} consumer
 * @param {(delivery:Delivery)=>Promise<void>} persist
 * @param {(error:unknown,delivery:Delivery)=>void} onFailure */
export function rawSubscriber(consumer, persist, onFailure) {
  let failed = false
  return async (/** @type {Delivery} */ delivery) => {
    if (failed) throw new Error('Consumer requires restart')
    try {
      const { topic, partition, message } = delivery
      await persist(delivery)
      await consumer.commitOffsets([
        { topic, partition, offset: String(BigInt(message.offset) + 1n) },
      ])
    } catch (error) {
      failed = true
      onFailure(error, delivery)
      throw error
    }
  }
}
