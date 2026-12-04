import Foundation
import Security

enum CredentialStore {
    static func run() -> Int32 {
        do {
            let data = FileHandle.standardInput.readDataToEndOfFile()
            guard let request = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let operation = request["operation"] as? String else { throw StoryloomError("Invalid credential request.") }
            let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: "com.rampantoctopus.storyloom.chatgpt",
                kSecAttrAccount as String: "local-host-and-accounts"]
            switch operation {
            case "get":
                var lookup = query
                lookup[kSecReturnData as String] = true
                lookup[kSecMatchLimit as String] = kSecMatchLimitOne
                var result: CFTypeRef?
                let status = SecItemCopyMatching(lookup as CFDictionary, &result)
                if status == errSecItemNotFound { FileHandle.standardOutput.write(Data("null".utf8)); return 0 }
                guard status == errSecSuccess, let bytes = result as? Data else {
                    throw StoryloomError("Keychain read failed (\(status)).")
                }
                FileHandle.standardOutput.write(bytes)
            case "set":
                guard let value = request["value"] else { throw StoryloomError("Missing credential record.") }
                let bytes = try JSONSerialization.data(withJSONObject: value)
                var status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: bytes] as CFDictionary)
                if status == errSecItemNotFound {
                    var item = query
                    item[kSecValueData as String] = bytes
                    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                    item[kSecAttrSynchronizable as String] = false
                    status = SecItemAdd(item as CFDictionary, nil)
                }
                guard status == errSecSuccess else { throw StoryloomError("Keychain write failed (\(status)).") }
                FileHandle.standardOutput.write(Data("true".utf8))
            default: throw StoryloomError("Unknown credential action.")
            }
            return 0
        } catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            return 1
        }
    }
}
