import { describe, expect, test } from 'vitest'

import { Activity } from '../as/activity'
import { Actor } from '../as/actor'
import { type DBKeyPackage } from '../model/db-keypackage'
import { CodecMls } from './codecMls'
import { cipherSuiteImplementation, newKeyPackage } from './cryptography'
import { replacedKeyPackageIsStale } from './database'
import { type IController, type IDelivery, type IDirectory } from './interfaces'
import { FakeDatabase } from './testHarness'

// These tests run real MLS between two devices: Alice makes a group with a KeyPackage that
// she fetched from Bob, and Bob receives the Welcome after he has replaced that KeyPackage.

const ALICE = 'https://alice.example/@alice'
const BOB = 'https://bob.example/@bob'

// KeyPackageDatabase is a FakeDatabase that remembers KeyPackages
class KeyPackageDatabase extends FakeDatabase {
	keyPackages: DBKeyPackage[] = []

	override async replacedKeyPackages(): Promise<DBKeyPackage[]> {
		return this.keyPackages.filter(item => item.replacedDate != undefined)
	}
	override async deleteReplacedKeyPackage(checksum: string): Promise<void> {
		this.keyPackages = this.keyPackages.filter(item => item.replacedDate == undefined || item.checksum != checksum)
	}

	// rotate publishes a new current KeyPackage and keeps the previous one
	async rotate(actorId: string, checksum: string): Promise<DBKeyPackage> {
		const { publicPackage, privatePackage } = await newKeyPackage(actorId)
		const current = {
			id: 'self',
			publicKeyPackage: publicPackage,
			privateKeyPackage: privatePackage,
			checksum: checksum,
		} as DBKeyPackage

		this.keyPackages = this.keyPackages.map(item => ({ ...item, id: item.checksum, replacedDate: item.replacedDate ?? Date.now() }))
		this.keyPackages.push(current)
		return current
	}
}

// makeDevice returns a codec for the actor, its database, and the activities it sends
async function makeDevice(actorId: string, database: KeyPackageDatabase, directory: Partial<IDirectory> = {}) {
	const sent: Activity[] = []
	const current = database.keyPackages.find(item => item.replacedDate == undefined)!

	let rotations = 0
	const codec = new CodecMls(
		{ createOrUpdateKeyPackage: () => database.rotate(actorId, 'rotated-' + String(++rotations)) } as unknown as IController,
		database,
		{ sendActivity: async (activity: Activity) => { sent.push(activity) } } as unknown as IDelivery,
		directory as IDirectory,
		await cipherSuiteImplementation(),
		current.publicKeyPackage,
		current.privateKeyPackage,
		new Actor({ id: actorId }),
		'urn:uuid:' + actorId,
	)
	return { codec, sent, rotations: () => rotations }
}

// makeWelcome returns the Welcome that Alice sends after adding Bob with the provided KeyPackage
async function makeWelcome(keyPackage: DBKeyPackage): Promise<Activity> {
	const database = new KeyPackageDatabase()
	await database.rotate(ALICE, 'alice')
	const { codec, sent } = await makeDevice(ALICE, database, { getKeyPackages: async () => [keyPackage.publicKeyPackage] })
	await codec.createGroup([BOB])
	return sent.find(activity => activity.objectAsDocument().type() == 'Welcome')!
}

describe('receiving a Welcome', () => {

	test('joins with the current KeyPackage, then cycles it', async () => {
		const database = new KeyPackageDatabase()
		const current = await database.rotate(BOB, 'first')
		const bob = await makeDevice(BOB, database)

		await bob.codec.receiveActivity(await makeWelcome(current))

		expect(database.savedGroups).toHaveLength(1)
		expect(database.savedGroups[0]!.members.sort()).toEqual([ALICE, BOB])
		expect(bob.rotations()).toBe(1)
		expect(database.keyPackages.map(item => item.checksum)).toEqual(['rotated-1'])
	})

	test('joins with a KeyPackage that has since been replaced, and keeps the current one', async () => {
		const database = new KeyPackageDatabase()
		const replaced = await database.rotate(BOB, 'first')
		const welcome = await makeWelcome(replaced)
		await database.rotate(BOB, 'second')
		const bob = await makeDevice(BOB, database)

		await bob.codec.receiveActivity(welcome)

		expect(database.savedGroups).toHaveLength(1)
		expect(bob.rotations()).toBe(0)
		expect(database.keyPackages.map(item => item.checksum)).toEqual(['second'])
	})

	test('ignores a Welcome made with a KeyPackage this device does not have', async () => {
		const database = new KeyPackageDatabase()
		await database.rotate(BOB, 'first')
		const bob = await makeDevice(BOB, database)

		const elsewhere = new KeyPackageDatabase()
		await bob.codec.receiveActivity(await makeWelcome(await elsewhere.rotate(BOB, 'other-device')))

		expect(database.savedGroups).toHaveLength(0)
		expect(database.keyPackages.map(item => item.checksum)).toEqual(['first'])
	})
})

test('a replaced KeyPackage is stale after 7 days, and the current one never is', () => {
	const day = 24 * 60 * 60 * 1000
	const now = Date.now()
	expect(replacedKeyPackageIsStale({} as DBKeyPackage, now)).toBe(false)
	expect(replacedKeyPackageIsStale({ replacedDate: now - 6 * day } as DBKeyPackage, now)).toBe(false)
	expect(replacedKeyPackageIsStale({ replacedDate: now - 8 * day } as DBKeyPackage, now)).toBe(true)
})
